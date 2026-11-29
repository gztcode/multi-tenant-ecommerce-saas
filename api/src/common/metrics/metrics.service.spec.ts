import { Logger } from '@nestjs/common';
import { MetricsService } from './metrics.service';
import {
  isPlatformScope,
  tenantContext,
  type TenantContextValue,
} from '../tenant/tenant-context';
import { TenantScopeError } from '../tenant/tenant-scope.error';

/**
 * MetricsService 的单元测试（阶段 11：可观测性）。
 *
 * 只测可断言的核心行为：HTTP RED 记录、卡单 gauge 的跨租户统计、
 * 队列轮询在 Redis 抖动时不炸。进程默认指标（collectDefaultMetrics）
 * 与 BullMQ 的对接不在此覆盖。
 *
 * ⚠️ 卡单指标的 fake prisma 必须复刻「租户作用域判定发生在 await 的那一刻」，
 *    否则测不出「同步回调丢租户上下文」这个缺陷（详见 FakePrismaPromise）。
 */

/** 卡单判定阈值：30 分钟（与 metrics.service.ts 的 STUCK_THRESHOLD_MS 保持一致） */
const STUCK_THRESHOLD_MS = 30 * 60 * 1000;

/** 固定的「库时钟」——卡单阈值的基准时刻 */
const DB_NOW = new Date('2026-11-11T00:00:00Z');

/**
 * 模拟真实的 PrismaPromise（thenable 而非原生 Promise）。
 *
 * ⚠️ 为什么要自己造 thenable：真实 Prisma 的 query 扩展 handler 体是在
 *    **then() 被调用时**（也就是「await 的那一刻」）才执行的，租户作用域判定
 *    就发生在那一刻。若换成原生 Promise（mockResolvedValue），executor 会在
 *    调用时刻同步跑完，作用域检查提前发生——`tenantContext.run()` 用同步回调
 *    时上下文丢失的缺陷就测不出来，测试会永远绿（假阳性）。
 */
class FakePrismaPromise<T> implements PromiseLike<T> {
  constructor(private readonly execute: () => T) {}

  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    try {
      return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
    } catch (error) {
      const reason =
        error instanceof Error
          ? error
          : new Error(`执行失败：${String(error)}`);
      return Promise.reject(reason).then(onfulfilled, onrejected);
    }
  }
}

/**
 * 复刻 `tenant-prisma.service.ts` 的 `resolveScope()`：
 * Payment / Payout 是租户作用域模型，查询时必须有上下文，
 * 跨租户统计还必须显式进平台作用域。
 */
const assertPlatformScope = (model: string): void => {
  const context = tenantContext.getStore();
  if (!context) {
    throw new TenantScopeError(
      `模型 ${model} 是租户作用域的，但当前请求没有租户上下文，拒绝访问`,
    );
  }
  if (!isPlatformScope(context)) {
    throw new TenantScopeError(
      `模型 ${model} 是租户作用域的，但当前请求既不是租户作用域也不是平台作用域，拒绝访问`,
    );
  }
};

interface CountArgs {
  where?: { status?: string; updatedAt?: { lt?: Date } };
}

/** count 真正执行（await 的那一刻）时观察到的上下文与查询参数 */
interface ExecutedScope {
  model: string;
  context: TenantContextValue | undefined;
  args: CountArgs;
}

interface FakePrismaOptions {
  paymentCount?: number;
  payoutCount?: number;
  /** 库时钟（卡单阈值的基准时刻） */
  now?: Date;
  /** 模拟库不可达：count 在执行时抛这个错 */
  failure?: Error;
}

/** 造一个带 `jobCountsOf` 的 QueueService 替身（队列名任意、计数相同） */
const makeQueueService = (counts: Record<string, number> | 'broken') =>
  ({
    jobCountsOf:
      counts === 'broken'
        ? jest.fn().mockRejectedValue(new Error('Redis down'))
        : jest.fn().mockResolvedValue(counts),
  }) as never;

/**
 * 造 prisma 替身：count 在 **await 的那一刻** 才判定租户作用域，
 * 与真实 Prisma 扩展的行为一致。
 */
const makePrisma = (options: FakePrismaOptions = {}) => {
  const executedScopes: ExecutedScope[] = [];

  const countFor = (model: string, value: number) => (args: CountArgs) =>
    new FakePrismaPromise<number>(() => {
      executedScopes.push({
        model,
        context: tenantContext.getStore(),
        args,
      });
      assertPlatformScope(model);
      if (options.failure !== undefined) {
        throw options.failure;
      }
      return value;
    });

  const paymentCount = jest.fn(countFor('Payment', options.paymentCount ?? 0));
  const payoutCount = jest.fn(countFor('Payout', options.payoutCount ?? 0));

  const prisma = {
    payment: { count: paymentCount },
    payout: { count: payoutCount },
    // 卡单阈值的基准时刻改用库时钟（与应用时钟解耦，见 pollStuckWork 注释）
    databaseNow: jest.fn().mockResolvedValue(options.now ?? DB_NOW),
  };

  return { prisma: prisma as never, paymentCount, payoutCount, executedScopes };
};

interface ServiceHarness {
  service: MetricsService;
  paymentCount: jest.Mock<FakePrismaPromise<number>, [CountArgs]>;
  payoutCount: jest.Mock<FakePrismaPromise<number>, [CountArgs]>;
  executedScopes: ExecutedScope[];
}

const createService = (
  prismaOptions: FakePrismaOptions = {},
  queueCounts: Record<string, number> | 'broken' = { waiting: 2, active: 1 },
): ServiceHarness => {
  const fake = makePrisma(prismaOptions);
  const service = new MetricsService(
    fake.prisma,
    makeQueueService(queueCounts),
  );
  return {
    service,
    paymentCount: fake.paymentCount,
    payoutCount: fake.payoutCount,
    executedScopes: fake.executedScopes,
  };
};

/** 读一个无 label 的 gauge 的样本值 */
const gaugeValue = async (
  service: MetricsService,
  name: string,
): Promise<number | undefined> => {
  const metric = service.registry.getSingleMetric(name);
  if (!metric) {
    throw new Error(`指标 ${name} 没有注册`);
  }
  const snapshot = await metric.get();
  return snapshot.values[0]?.value;
};

describe('MetricsService', () => {
  it('recordHttpRequest 记录计数与耗时（路由模板作为 label）', async () => {
    const { service } = createService();
    await service.poll();

    service.recordHttpRequest('POST', '/api/v1/orders', 201, 0.123);
    service.recordHttpRequest('POST', '/api/v1/orders', 500, 0.5);

    const text = await service.registry.metrics();
    expect(text).toContain(
      'ecommerce_http_requests_total{method="POST",route="/api/v1/orders",status="201"} 1',
    );
    expect(text).toContain(
      'ecommerce_http_requests_total{method="POST",route="/api/v1/orders",status="500"} 1',
    );
    expect(text).toContain('ecommerce_http_request_duration_seconds');
  });

  it('⚠️ 卡单 gauge：REFUNDING / PROCESSING 超阈值的单数进指标', async () => {
    const { service } = createService({ paymentCount: 2, payoutCount: 1 });
    await service.poll();

    // 用真实 prom-client 的取值接口断言样本值（不是断言 set 被调用过）
    expect(
      await gaugeValue(service, 'ecommerce_payments_refunding_stuck'),
    ).toBe(2);
    expect(
      await gaugeValue(service, 'ecommerce_payouts_processing_stuck'),
    ).toBe(1);

    const text = await service.registry.metrics();
    expect(text).toContain('ecommerce_payments_refunding_stuck 2');
    expect(text).toContain('ecommerce_payouts_processing_stuck 1');
  });

  it('⚠️ 卡单统计必须在平台作用域里执行（租户上下文不能丢）', async () => {
    // count 的租户作用域判定发生在 await 的那一刻；上下文不在平台作用域
    // 会抛 TenantScopeError，卡单指标就永远上报不了。
    const { service, executedScopes } = createService({
      paymentCount: 1,
      payoutCount: 1,
    });
    await service.poll();

    expect(executedScopes).toHaveLength(2);
    for (const scope of executedScopes) {
      expect(scope.context).toBeDefined();
      expect(isPlatformScope(scope.context)).toBe(true);
    }
  });

  it('⚠️ 卡单阈值用库时钟推算，count 的 where 条件正确', async () => {
    const now = new Date('2026-11-11T08:30:00Z');
    const { service, paymentCount, payoutCount } = createService({ now });
    await service.poll();

    const threshold = new Date(now.getTime() - STUCK_THRESHOLD_MS);
    expect(paymentCount).toHaveBeenCalledTimes(1);
    expect(paymentCount.mock.calls[0][0]).toEqual({
      where: { status: 'REFUNDING', updatedAt: { lt: threshold } },
    });
    expect(payoutCount).toHaveBeenCalledTimes(1);
    expect(payoutCount.mock.calls[0][0]).toEqual({
      where: { status: 'PROCESSING', updatedAt: { lt: threshold } },
    });
  });

  it('⚠️ 库不可达时轮询不炸，但必须留下 warn 日志（不能静默吞异常）', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    try {
      const { service } = createService({
        failure: new Error('连接超时'),
      });

      await expect(service.poll()).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = String(warnSpy.mock.calls[0][0]);
      expect(message).toContain('连接超时');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('fake prisma 的作用域守卫是真的（不在平台作用域就抛 TenantScopeError）', async () => {
    // 这条用例是上面几条的「假阳性护栏」：证明 fake 的守卫不是摆设，
    // 没有租户上下文时确实会拒绝查询。
    const { paymentCount } = makePrisma({ paymentCount: 3 });

    await expect(paymentCount({ where: {} })).rejects.toBeInstanceOf(
      TenantScopeError,
    );
  });

  it('队列深度按 queue × state 展开', async () => {
    const { service } = createService({}, { waiting: 7, failed: 3 });
    await service.poll();

    const text = await service.registry.metrics();
    expect(text).toContain(
      'ecommerce_queue_jobs{queue="payment-webhook",state="waiting"} 7',
    );
    expect(text).toContain(
      'ecommerce_queue_jobs{queue="payment-webhook",state="failed"} 3',
    );
  });

  it('⚠️ 队列抖动（jobCountsOf 拒绝）不炸轮询，本轮只缺队列指标', async () => {
    const { service } = createService({}, 'broken');

    await expect(service.poll()).resolves.toBeUndefined();
    const text = await service.registry.metrics();
    // gauge 的 HELP/TYPE 行恒存在；断言的是**样本行**（带 label）不存在
    expect(text).not.toMatch(/ecommerce_queue_jobs\{/);
  });
});
