import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { MetricsService } from '../../common/metrics/metrics.service';
import {
  platformScope,
  runForTenant,
  tenantContext,
} from '../../common/tenant/tenant-context';
import { TenantPrismaService } from '../../common/tenant/tenant-prisma.service';
import { OrderTimeoutService } from './order-timeout.service';

/** 默认扫描周期（毫秒）：1 分钟 */
const DEFAULT_INTERVAL_MS = 60_000;

/**
 * 默认宽限期（毫秒）：过期不足这么久的不处理。
 *
 * ⚠️ 为什么要留宽限期：正常的超时释放是「下单时投一个延迟任务」，
 * 它大约就在 `payExpiresAt` 附近触发。兜底扫描没必要抢在它前面做同一件事——
 * 两边都是条件更新，抢也不会错，但能少一半无谓的写。
 */
const DEFAULT_GRACE_MS = 60_000;

/** 默认每轮最多处理多少单 —— 防一次扫太多把库压住 */
const DEFAULT_MAX_PER_ROUND = 100;

/** 一轮扫描的结果（数字含义与 `CompensationService.releaseStuckOrders` 一致） */
export interface OrderTimeoutScanResult {
  /** 本轮扫到的候选订单数 */
  scanned: number;
  /** 本轮真的关闭（并释放预占）的订单数 */
  released: number;
  /** 单条处理抛异常的条数 */
  failed: number;
}

/**
 * 读一个非负整数环境变量；缺失或非法时用默认值。
 *
 * ⚠️ 非法值**回落到默认值**而不是抛错：扫描是兜底设施，
 * 配置写错时宁可按默认值继续扫，也不要让进程起不来。
 */
function readIntEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) {
    return fallback;
  }
  return Math.floor(parsed);
}

/**
 * 订单支付超时的**兜底扫描**。
 *
 * ## 它兜的是哪个洞
 *
 * 超时释放的正路是「下单事务提交后投一个延迟任务」
 * （`OrderService` 里的 `addDelayed(PAYMENT_TIMEOUT_QUEUE, 'release', ...)`）。
 * 投递失败只打日志、不影响下单 —— 这是有意的，但代价是：
 *
 * - Redis 抖动 / 投递调用失败；
 * - 进程在投递前后崩溃；
 * - job 三次重试耗尽进了失败队列；
 * - 运维误清了队列；
 *
 * 任何一条发生，订单就**永远停在 `PENDING_PAYMENT`**，预占的库存与优惠券
 * **永久回不来**，而且没有任何告警。本服务是第二条路：周期性地把
 * 「已过 `payExpiresAt` 仍是 `PENDING_PAYMENT`」的订单捡回来。
 *
 * ## 复用同一套释放逻辑
 *
 * 关单**不另写一份实现**：逐单调
 * `OrderTimeoutService.releaseExpiredOrder(orderId)`，它已经做了
 * 「判 `payExpiresAt` → 条件更新 `PENDING_PAYMENT → CLOSED` →
 * 同事务释放库存与优惠券」。
 *
 * ## 扫描在平台作用域下做，写操作回到租户作用域
 *
 * 扫描要跨租户（所有租户的卡单），所以查询包在
 * `tenantContext.run(platformScope(), ...)` 里；真正的写操作逐单用
 * `runForTenant(order.tenantId, ...)` 切回该订单自己的租户上下文 ——
 * 租户 id 取自库里（可信源），绝不来自客户端。
 *
 * ## 多副本下不会重复关单
 *
 * 每个副本都有自己的定时器，可能同时扫到同一单。正确性不靠「只有一个副本在扫」，
 * 而靠 `releaseExpiredOrder` 里的**条件更新**：把 `status = 'PENDING_PAYMENT'`
 * 放进 `where`，按受影响行数判定赢家；只有赢家才释放预占。
 * 抢输的一方拿到 false，什么都不做。
 *
 * ## 为什么用 setInterval 而不是队列里的重复任务
 *
 * - **启动即扫一次**：进程重启后立刻把上一轮遗留的卡单捡回来，不用等一个周期；
 * - **不依赖 Redis**：队列调度的前提是 Redis 可用（`QueueService.onModuleInit`
 *   里注册重复任务失败会直接让进程起不来）。而 Redis 抖动恰恰是这条兜底
 *   要覆盖的故障之一 —— 兜底手段不能和被兜底的组件同归于尽；
 * - **退出可清理**：`onModuleDestroy` 里 `clearInterval`，定时器还有 `unref()`，
 *   不阻止进程退出（做法同 `MetricsService` / `MediaService`）。
 */
@Injectable()
export class OrderTimeoutScanService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrderTimeoutScanService.name);

  /** 扫描周期（毫秒） */
  private readonly intervalMs: number;
  /** 宽限期（毫秒） */
  private readonly graceMs: number;
  /** 每轮最多处理多少单 */
  private readonly maxPerRound: number;

  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: TenantPrismaService,
    private readonly orderTimeout: OrderTimeoutService,
    private readonly metrics: MetricsService,
  ) {
    this.intervalMs = readIntEnv(
      'ORDER_TIMEOUT_SCAN_INTERVAL_MS',
      DEFAULT_INTERVAL_MS,
      0,
    );
    this.graceMs = readIntEnv(
      'ORDER_TIMEOUT_SCAN_GRACE_MS',
      DEFAULT_GRACE_MS,
      0,
    );
    this.maxPerRound = readIntEnv(
      'ORDER_TIMEOUT_SCAN_MAX_PER_ROUND',
      DEFAULT_MAX_PER_ROUND,
      1,
    );
  }

  async onModuleInit(): Promise<void> {
    // ⚠️ **`ORDER_TIMEOUT_SCAN_INTERVAL_MS=0` 表示整个扫描关闭**（连启动扫描
    //    也不做）：e2e 里一个进程会建多个 app 实例，后台定时器会与用例
    //    抢同一单（例如用例故意把 `payExpiresAt` 改到过去，等的是自己手动
    //    调 `scanOnce()`）。用例需要扫描时**直接调 `scanOnce()`**。
    if (this.intervalMs === 0) {
      this.logger.log(
        '订单超时兜底扫描已关闭（ORDER_TIMEOUT_SCAN_INTERVAL_MS=0）',
      );
      return;
    }

    // ⚠️ **启动即扫一次**：进程刚起来时不该等满一个周期 —— 上一轮中断
    //    留下的卡单正等着被释放。
    //
    // ⚠️ 这里 await 而不是 fire-and-forget：让「第一次扫描」在应用就绪前
    //    跑完，测试与运维看到的启动状态才确定。库不可达时只记日志，
    //    绝不拖住启动（下一轮定时扫描还会再来）。
    try {
      await this.scanOnce();
    } catch (error) {
      this.logger.error(
        '兜底扫描首次执行失败',
        error instanceof Error ? error.stack : undefined,
      );
    }

    // unref：定时器不阻止进程退出（graceful shutdown 时少一个牵挂）
    this.timer = setInterval(() => {
      void this.scanOnce().catch((error: unknown) => {
        this.logger.error(
          '兜底扫描执行失败',
          error instanceof Error ? error.stack : undefined,
        );
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * 扫一轮：把「过期且过了宽限期、仍是待支付」的订单关掉。
   *
   * 每轮最多 `maxPerRound` 单，一轮处理不完由下一轮接着做 ——
   * 不在这里循环到扫空，避免一次把连接池占满。
   */
  async scanOnce(): Promise<OrderTimeoutScanResult> {
    // ⚠️ 时钟走库：`payExpiresAt` 是库时钟写的，比较基准也要同源，
    //    否则多副本时钟偏差会让「过期了多久」整体偏移。
    const now = await this.prisma.databaseNow();
    const cutoff = new Date(now.getTime() - this.graceMs);

    // ⚠️ **平台作用域下扫** —— 要找所有租户的卡单。
    //    只取 id / tenantId / orderNo / payExpiresAt，不把整行捞出来。
    const candidates = await tenantContext.run(platformScope(), async () =>
      this.prisma.order.findMany({
        where: {
          status: OrderStatus.PENDING_PAYMENT,
          payExpiresAt: { lt: cutoff },
        },
        orderBy: { payExpiresAt: 'asc' },
        take: this.maxPerRound,
        select: { id: true, tenantId: true, orderNo: true, payExpiresAt: true },
      }),
    );

    let released = 0;
    let failed = 0;

    for (const order of candidates) {
      try {
        // ⚠️ **必须在该订单的租户上下文里调**：`releaseExpiredOrder` 查的是
        //    租户作用域的 `Order`，平台作用域下改租户数据既过不了隔离，
        //    也不是这里该做的事。
        const done = await runForTenant(order.tenantId, async () =>
          this.orderTimeout.releaseExpiredOrder(order.id),
        );
        if (done) {
          released += 1;
          this.metrics.recordOrderTimeoutReleased();
          const overdueMs = order.payExpiresAt
            ? Math.round(now.getTime() - order.payExpiresAt.getTime())
            : 0;
          // ⚠️ 关单是**业务上重要的补偿动作**（用户看到的订单被关、库存回流），
          //    用 warn 而不是 info：线上出现就该能被告警规则抓到。
          this.logger.warn(
            `兜底扫描关闭超时订单：订单 ${order.orderNo}（${order.id}）已过期 ${overdueMs} 毫秒`,
          );
        }
      } catch (error) {
        failed += 1;
        // 单条失败不影响同轮其他订单：下一轮还会再扫到它
        this.logger.error(
          `兜底扫描释放订单失败：订单 ${order.orderNo}（${order.id}）`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }

    this.metrics.recordOrderTimeoutScanned(candidates.length);
    this.logger.debug(
      `兜底扫描完成：扫到 ${candidates.length} 单，关闭 ${released} 单，失败 ${failed} 单`,
    );

    return { scanned: candidates.length, released, failed };
  }
}
