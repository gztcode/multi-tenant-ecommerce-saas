import { Injectable } from '@nestjs/common';

import { RedisLockService } from '../lock/redis-lock.service';

/**
 * 「计数 + 首次设 TTL」的原子脚本。
 *
 * ⚠️ **必须原子**：分开写 `INCR` 再 `EXPIRE`，两个请求交错时
 *    会出现「INCR 之后、EXPIRE 之前」另一个请求也 INCR 的窗口，
 *    极端情况下 key 会**永不过期**——那块计数就再也清不掉了。
 *    Lua 脚本在 Redis 里是原子的，天然没有这个窗口。
 * ⚠️ **只在 `INCR` 返回 1 时才设 TTL**：即「窗口从第一次计数起算」，
 *    与认证侧进程内实现的 `firstAt` 语义一致（窗口不滑动）。
 */
const INCR_SCRIPT = [
  "local count = redis.call('INCR', KEYS[1])",
  'if count == 1 then',
  "  redis.call('PEXPIRE', KEYS[1], ARGV[1])",
  'end',
  'return count',
].join('\n');

/**
 * Redis 固定窗口计数器（多副本一致）。
 *
 * ## 为什么要有这个「公用实现」
 *
 * 仓库里有两处需要「窗口内计数」的限流：
 * - 游客查单（`modules/order`）：要**跨副本**一致，所以放 Redis；
 * - 认证（`modules/auth`）：现在是进程内计数（`RateLimitCounter`），
 *   多副本部署时上限会按副本数放大——真要上多副本就换成这个类。
 *
 * 两边的窗口语义必须一样（「从第一次计数起算、不滑动」），
 * 所以 Redis 侧的计数原语只写一份放在这里，各服务自己决定 key 与阈值。
 *
 * ⚠️ **Redis 不可用时抛异常**，由调用方决定 fail-open 还是 fail-closed
 *    （游客查单选 fail-open：宁可少一层防爆破，也不能把所有人的查单一起锁死）。
 *
 * ⚠️ **复用 `RedisLockService` 的那条共享连接**（`lockService.redis`）：
 *    连接数、连接池参数、错误监听都只有一份，不要再 new 一条。
 */
@Injectable()
export class RedisWindowCounter {
  constructor(private readonly lockService: RedisLockService) {}

  /**
   * 记一次，返回窗口内的累计次数。
   *
   * 窗口从**第一次**计数起算（不滑动）：窗口内第 30 次计数不会把
   * 过期时间往后推——否则持续攻击者只要一直打就能让计数永不过期。
   */
  async increment(key: string, windowMs: number): Promise<number> {
    const raw: unknown = await this.lockService.redis.eval(
      INCR_SCRIPT,
      1,
      key,
      String(windowMs),
    );
    const count = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(count) ? count : 0;
  }

  /** 读当前次数；key 不存在（没记过 / 已过期）→ 0 */
  async read(key: string): Promise<number> {
    const raw: string | null = await this.lockService.redis.get(key);
    if (raw === null) return 0;
    const count = Number(raw);
    return Number.isFinite(count) ? count : 0;
  }

  /** 清零（删掉 key） */
  async reset(key: string): Promise<void> {
    await this.lockService.redis.del(key);
  }
}
