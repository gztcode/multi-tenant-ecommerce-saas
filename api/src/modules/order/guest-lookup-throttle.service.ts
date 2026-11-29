import { Injectable, Logger } from '@nestjs/common';
import { isIP } from 'node:net';

import { RedisWindowCounter } from '../../common/rate-limit/redis-window-counter';
import type { RateLimitRule } from '../../common/rate-limit/rate-limit-rule';

/** 失败计数窗口（毫秒）——两个维度共用同一个窗口，措辞也就能统一 */
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

/**
 * 「来源 IP × 订单号」维度的规则：同一订单号连续失败 5 次即熔断 10 分钟。
 *
 * ⚠️ **这条是既有规则，不要放宽**（阶段 11 的 P1 修复定的）。
 */
const ORDER_FAILURE_RULE: RateLimitRule = {
  max: 5,
  windowMs: ATTEMPT_WINDOW_MS,
};

/**
 * 「来源 IP」全局维度的**生产**阈值：10 分钟内失败 30 次即熔断。
 *
 * ## 为什么是 30
 *
 * 1. **和认证侧同量级**：`AuthThrottleService` 的 IP 维度
 *    （`loginIp`）是 30 次 / 15 分钟。两边都是「一个出口 IP 的失败总量」
 *    这件事，阈值量级应该一致——认证侧是全仓限流基线，
 *    游客查单没理由比登录更严（查单是低价值只读接口，登录要挡密码喷洒）。
 * 2. **必须严格大于订单号维度的 5**：全局闸是**兜底**而不是替代。
 *    若全局阈值也是 5，共享出口 IP 上两个人各打错一次手机号就会被连坐；
 *    而且订单号维度（5 次 / 10 分钟）本来就是更严的那道闸，
 *    全局闸等于永远轮不到上场，就白加了。
 * 3. **不能小到把正常客户锁死**：住宅 / 办公 NAT 下一个公网 IP 可能对应
 *    几十个真实用户。30 次 / 10 分钟意味着该 IP 上平均每人至少错 3 次
 *    （10 人）或 1 次（30 人）才会熔断——正常输入错误的量级远低于此。
 * 4. **要能挡住枚举**：订单号的随机部分（36 进制 10 位，约 3.6e15 空间）
 *    不可穷举，攻击者只能拿**已知或泄露的订单号**去猜手机号。
 *    30 次 / 10 分钟 ≈ 4,320 次 / 天 / IP，把「一个 IP 猜 N 个订单号 ×
 *    M 个手机号」的总成本压到可控范围；修复前每换一个订单号计数就归零，
 *    这条路径完全没有上限。
 */
export const IP_FAILURE_RULE_PRODUCTION: RateLimitRule = {
  max: 30,
  windowMs: ATTEMPT_WINDOW_MS,
};

/**
 * 非生产环境的 IP 维度阈值：宽到本地开发与 e2e 基本不可能触发
 * （与认证侧 `NON_PRODUCTION_RULES` 同一个思路）。
 */
export const IP_FAILURE_RULE_NON_PRODUCTION: RateLimitRule = {
  max: 3_000,
  windowMs: ATTEMPT_WINDOW_MS,
};

/**
 * 收紧 IP 全局阈值的配置项（**只能调低，不能调高**）。
 *
 * 用途：e2e 要按**生产阈值**（30）验证闸门真的会在第 31 次熔断，
 * 而非生产默认是 3000（本地开发与 e2e 批量跑不该误伤）。
 *
 * ⚠️ **只能收紧**：生效值 = `min(配置值, 环境默认值)`。
 *    放宽阈值等于削弱防爆破，不该由一个环境变量决定——
 *    真要放宽，改代码里的常量并走评审。
 */
export const IP_FAILURE_LIMIT_ENV = 'GUEST_LOOKUP_IP_FAILURE_LIMIT';

/**
 * Redis 不可用时的**降级短路窗口**（毫秒）。
 *
 * 连接参数是 `connectTimeout: 3000` + `maxRetriesPerRequest: 2`，
 * 一次失败的命令最多要等好几秒。查单是面向用户的读接口，
 * 不能每个请求都陪着 Redis 一起等——所以一旦失败，
 * 接下来这段时间内**不再尝试** Redis，直接放行。
 */
const DEGRADED_COOLDOWN_MS = 30 * 1000;

/** Redis key 前缀，避免与 BullMQ / 锁的 key 撞车 */
const KEY_PREFIX = 'guestlookup:attempts:';

/** IP 全局维度的 key 前缀（与订单号维度分开，互不覆盖） */
const IP_KEY_PREFIX = 'guestlookup:ip-attempts:';

/**
 * 游客查单的防爆破计数器（阶段 11，P1 修复；安全审计 L6 补 IP 全局维度）。
 *
 * ## 现在按什么计数（两个维度）
 *
 * 1. **「来源 IP × 订单号」**：同一来源对同一订单号连续失败 5 次后熔断
 *    10 分钟，成功一次即清零。
 * 2. **「来源 IP」全局**（L6 新增）：同一来源在 10 分钟窗口内的**失败总量**
 *    达到 30 次即熔断，**不论订单号换成什么**。
 *
 * ## 第 2 条为什么必须有
 *
 * 第 1 条只按订单号隔离计数，**换一个订单号计数就归零**。
 * 攻击者只要轮换订单号，就能对同一批手机号无限次尝试，
 * 永远碰不到 5 次的阈值——防爆破形同虚设。
 * 订单号维度挡的是「盯死一个订单号猜手机号」，
 * IP 全局维度挡的正是「换订单号持续枚举」这条绕过路径。
 *
 * ### 只记失败，不记成功；成功也**不清**全局计数
 *
 * - **成功不计入**：查单成功说明这组 (订单号, 手机号) 是对的，
 *   没有消耗任何爆破额度，不该惩罚共享出口 IP 的正常用户。
 * - **成功不清零**：⚠️ 这是刻意的（与认证侧「登录成功不清 IP 计数」同一思路）。
 *   攻击者只要有一组自己下单得到的合法 (订单号, 手机号)，
 *   就能反复「查成功」把全局额度清零——那样全局闸等于没加。
 *   宁可让共享出口 IP 上的正常用户多担一次失败额度，
 *   也不能给爆破者一个「自己重置配额」的口子。
 * - 只清**订单号维度**：查单成功后那一个订单号确实不用再防了。
 *
 * ## Redis 不可用怎么办（降级策略）
 *
 * **fail-open**：Redis 不可用 → 放行（不熔断）。
 *
 * 取舍：fail-closed 会在 Redis 抖动时把**所有**用户的查单一起锁死，
 * 那比失去防爆破保护更糟（查单是低价值、只读、无副作用的端点，
 * 网关层还有 `limit_req` 兜底）。但 fail-open 意味着**这段时间没有防爆破**，
 * 所以：
 * - 进入降级时打 `error` 日志（要能被告警看到）；
 * - 降级期间短路，不再反复连 Redis（避免把接口拖成几秒的慢请求）。
 */
@Injectable()
export class GuestLookupThrottleService {
  private readonly logger = new Logger(GuestLookupThrottleService.name);

  /** IP 全局维度实际生效的阈值（订单号维度固定 5 次 / 10 分钟） */
  private readonly ipFailureRule: RateLimitRule;

  /** 降级短路截止时间戳（毫秒）；0 = 不在降级中 */
  private degradedUntil = 0;

  constructor(private readonly counter: RedisWindowCounter) {
    this.ipFailureRule = this.resolveIpFailureRule();
  }

  /**
   * 这个来源对这个订单号是否已被熔断（订单号维度：5 次 / 10 分钟）。
   *
   * Redis 不可用时返回 false（fail-open）。
   */
  async isBlocked(ip: string | undefined, orderNo: string): Promise<boolean> {
    const count = await this.readCount(this.buildOrderKey(ip, orderNo));
    if (count === null) return false;
    return count >= ORDER_FAILURE_RULE.max;
  }

  /**
   * 这个来源的**全局**失败是否已达上限（IP 维度：30 次 / 10 分钟）。
   *
   * 与订单号维度并存：订单号维度管「盯死一个订单号」，
   * 这个维度管「换订单号持续枚举」。任一命中即熔断。
   */
  async isIpBlocked(ip: string | undefined): Promise<boolean> {
    const count = await this.readCount(this.buildIpKey(ip));
    if (count === null) return false;
    return count >= this.ipFailureRule.max;
  }

  /**
   * 记一次失败（查不到订单 / 手机号不匹配）。
   *
   * 两个维度都记：订单号维度管单订单的爆破，IP 维度管总量。
   */
  async recordFailure(ip: string | undefined, orderNo: string): Promise<void> {
    if (this.isDegraded()) return;
    try {
      await this.counter.increment(
        this.buildOrderKey(ip, orderNo),
        ORDER_FAILURE_RULE.windowMs,
      );
      await this.counter.increment(
        this.buildIpKey(ip),
        this.ipFailureRule.windowMs,
      );
    } catch (error) {
      this.markDegraded(error);
    }
  }

  /**
   * 查单成功 → 清零该「来源 IP × 订单号」的失败计数。
   *
   * ⚠️ **故意不清 IP 全局维度**：理由见类注释
   *    「成功也不清全局计数」——否则攻击者能拿一组合法组合反复重置配额。
   */
  async reset(ip: string | undefined, orderNo: string): Promise<void> {
    if (this.isDegraded()) return;
    try {
      await this.counter.reset(this.buildOrderKey(ip, orderNo));
    } catch (error) {
      this.markDegraded(error);
    }
  }

  /**
   * 读当前失败次数。Redis 不可用 → null（调用方按 fail-open 处理）。
   */
  private async readCount(key: string): Promise<number | null> {
    if (this.isDegraded()) return null;
    try {
      return await this.counter.read(key);
    } catch (error) {
      this.markDegraded(error);
      return null;
    }
  }

  /**
   * 决定 IP 全局维度实际生效的阈值。
   *
   * 优先级：环境变量（**只能收紧**） > 环境默认值（生产 30 / 非生产 3000）。
   */
  private resolveIpFailureRule(): RateLimitRule {
    const production = process.env.NODE_ENV === 'production';
    const base = production
      ? IP_FAILURE_RULE_PRODUCTION
      : IP_FAILURE_RULE_NON_PRODUCTION;

    const raw = process.env[IP_FAILURE_LIMIT_ENV];
    if (raw === undefined || raw.trim().length === 0) return base;

    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      this.logger.warn(
        `${IP_FAILURE_LIMIT_ENV} 不是正整数（收到「${raw}」），忽略该配置，使用默认阈值 ${base.max}`,
      );
      return base;
    }
    // 只能收紧：配置值高于环境默认值时按默认值算
    return { max: Math.min(parsed, base.max), windowMs: base.windowMs };
  }

  /**
   * 拼「来源 IP × 订单号」的 Redis key。
   *
   * 格式：`guestlookup:attempts:{ipLen}:{ip}:{encodedOrderNo}`
   *
   * - `{ipLen}` 是**长度前缀**：IPv6 的 `req.ip` 里带 `:`（如 `::ffff:127.0.0.1`），
   *   不带长度前缀就没法把「IP」和「订单号」切开；
   * - `{ip}` 已归一化（非法 IP 归到 `unknown` 桶）；
   * - `{encodedOrderNo}` 用 `encodeURIComponent` 编码：订单号是**攻击者可控**的
   *   自由文本（DTO 只限了长度 6~64，没限字符集），
   *   编码后 `:` 之类的字符不会破坏 key 的结构。
   */
  private buildOrderKey(ip: string | undefined, orderNo: string): string {
    const normalized = this.normalizeIp(ip);
    return `${KEY_PREFIX}${normalized.length}:${normalized}:${encodeURIComponent(orderNo)}`;
  }

  /**
   * 拼 IP 全局维度的 Redis key。
   *
   * 格式：`guestlookup:ip-attempts:{ipLen}:{ip}`
   *
   * 与订单号维度用**不同的前缀**而不是不同的分隔符：两个维度的生命周期
   * 不同（订单号维度成功即清，IP 维度不清），前缀分开才不会被误删。
   */
  private buildIpKey(ip: string | undefined): string {
    const normalized = this.normalizeIp(ip);
    return `${IP_KEY_PREFIX}${normalized.length}:${normalized}`;
  }

  /**
   * 归一化来源 IP。
   *
   * ⚠️ 非法 IP 一律归到 `unknown` 桶，**不做「原样当 IP 用」**：
   *    否则攻击者随手换一串字符串就能换一个计数桶，防爆破形同虚设。
   *    （真实流量里 `req.ip` 一定是合法 IP：网关用 `$proxy_add_x_forwarded_for`
   *    追加真实对端，api 只信任一跳，取最右一项。）
   */
  private normalizeIp(ip: string | undefined): string {
    if (!ip) return 'unknown';
    const trimmed = ip.trim();
    if (trimmed.length === 0) return 'unknown';
    return isIP(trimmed) === 0 ? 'unknown' : trimmed;
  }

  private isDegraded(): boolean {
    return Date.now() < this.degradedUntil;
  }

  /** 进入降级：记 error 日志 + 短路一段时间 */
  private markDegraded(error: unknown): void {
    const message = error instanceof Error ? error.message : 'UnknownError';
    if (!this.isDegraded()) {
      this.logger.error(
        `游客查单防爆破计数不可用，已降级为放行（${DEGRADED_COOLDOWN_MS / 1000} 秒内不再尝试 Redis）：${message}`,
      );
    }
    this.degradedUntil = Date.now() + DEGRADED_COOLDOWN_MS;
  }
}
