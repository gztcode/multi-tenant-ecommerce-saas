import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { TenantContextInterceptor } from '../src/modules/tenancy/tenant-context.interceptor';
import { TenantPrismaService } from '../src/common/tenant/tenant-prisma.service';
import {
  platformScope,
  tenantContext,
} from '../src/common/tenant/tenant-context';
import { http } from './helpers';
import { createMerchant, unique } from './merchant-fixture';
import { RedisLockService } from '../src/common/lock/redis-lock.service';

/** 原始值（跑完本文件后还原：e2e 全量跑在同一个进程里，环境变量会漏给后面的套件） */
const ORIGINAL_IP_FAILURE_LIMIT = process.env.GUEST_LOOKUP_IP_FAILURE_LIMIT;

/**
 * ⚠️ **必须在本文件被加载时就设好**：IP 维度的阈值从环境变量读取，
 *    而 `GuestLookupThrottleService` 在 `app.init()`（外层 beforeAll）时构造，
 *    放到 beforeAll 里就晚了。
 *
 * 非生产默认阈值是 3000（本地开发与 e2e 批量跑不该误伤），
 * 这里收紧到**生产值 30**，让 e2e 真的按生产阈值验证闸门。
 * ⚠️ 该变量**只能收紧不能放宽**（见 `GuestLookupThrottleService`）。
 */
process.env.GUEST_LOOKUP_IP_FAILURE_LIMIT = '30';

/**
 * 生产阈值：10 分钟内同一来源失败 30 次即熔断。
 *
 * ⚠️ **必须与 `GuestLookupThrottleService` 的 `IP_FAILURE_RULE_PRODUCTION` 一致**：
 *    这里刻意写成字面量（不 import 那个常量），是为了让「实现没接上闸门」时
 *    用例报的是「期望 429、实际 404」这种**能看懂的行为差异**，
 *    而不是「模块导出不存在」这种编译错误。
 *    改了生产阈值，这里也要跟着改（否则用例会红——这是故意的）。
 */
const IP_FAILURE_LIMIT = 30;

/** 夹具：必然能查到的收货手机号 */
const FIXTURE_PHONE_MATCH = '13800000000';
/** 夹具：必然查不到的手机号 */
const FIXTURE_PHONE_MISMATCH = '13911111111';
/** 夹具：必然不存在的订单号前缀（后面拼序号，保证每个订单号都不同） */
const FIXTURE_MISSING_ORDER_PREFIX = 'GL-MISSING-';

/**
 * 游客订单查询的 e2e（阶段 11）。
 *
 * 覆盖四个契约：
 * 1. 订单号 + 收货手机号同时匹配 → 200 + **最小投影**（无收货人字段）；
 * 2. 手机号不匹配 → 404，措辞与「订单不存在」一致（不给爆破区分信号）；
 * 3. 同 IP × 订单号失败 5 次 → 429（防穷举手机号）；
 * 4. 跨租户隔离：租户 A 的订单在租户 B 的子域名下查不到。
 *
 * 订单直接经 prisma 落库（platformScope）——被测的是查询契约，
 * 不是下单链路（order.e2e-spec.ts 已覆盖）。
 */

interface LookupBody {
  orderNo: string;
  status: string;
  totalAmount: number;
  itemCount: number;
  createdAt: string;
  paidAt: string | null;
}

describe('游客订单查询（阶段 11）', () => {
  let app: INestApplication;
  let prisma: TenantPrismaService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalInterceptors(app.get(TenantContextInterceptor));
    await app.init();

    prisma = app.get(TenantPrismaService);
  });

  afterAll(async () => {
    await app.close();
    if (ORIGINAL_IP_FAILURE_LIMIT === undefined) {
      delete process.env.GUEST_LOOKUP_IP_FAILURE_LIMIT;
    } else {
      process.env.GUEST_LOOKUP_IP_FAILURE_LIMIT = ORIGINAL_IP_FAILURE_LIMIT;
    }
  });

  /**
   * 每个用例前清掉游客查单的防爆破计数。
   *
   * ⚠️ **不清会假红**：没有 XFF 的请求都落在 `127.0.0.1` 这一个桶里，
   *    本文件一轮下来就有 7 次失败；本地重复跑几轮就会累积到 IP 维度阈值，
   *    于是「本该 404 的用例」变成 429，看着像回归。
   */
  beforeEach(async () => {
    const redis = app.get(RedisLockService).redis;
    const keys = await redis.keys('guestlookup:*');
    if (keys.length > 0) await redis.del(...keys);
  });

  /** 直接落一条订单（绕过下单链路），返回订单号 */
  async function seedOrder(
    tenantId: string,
    over: Partial<{ orderNo: string; receiverPhone: string }> = {},
  ): Promise<string> {
    const orderNo = over.orderNo ?? `GL${unique()}`;
    await tenantContext.run(platformScope(), async () => {
      await prisma.order.create({
        data: {
          tenantId,
          orderNo,
          status: 'PAID',
          totalAmount: 9900,
          itemCount: 2,
          receiverName: '张三',
          receiverPhone: over.receiverPhone ?? '13800000000',
          province: '浙江省',
          city: '杭州市',
          district: '西湖区',
          detail: '文一西路 100 号',
          paidAt: new Date(),
        } as never,
      });
    });
    return orderNo;
  }

  it('订单号 + 收货手机号匹配 → 200 且只含最小投影', async () => {
    const merchant = await createMerchant(app, prisma);
    const orderNo = await seedOrder(merchant.tenantId);

    const response = await http(app)
      .post('/api/v1/orders/guest-lookup')
      .set('x-tenant-subdomain', merchant.subdomain)
      .send({ orderNo, phone: '13800000000' })
      .expect(201);

    const body = response.body as LookupBody;
    expect(body.orderNo).toBe(orderNo);
    expect(body.status).toBe('PAID');
    expect(body.totalAmount).toBe(9900);
    expect(body.itemCount).toBe(2);
    // ⚠️ 最小投影：收货人信息一律不出现
    expect(body).not.toHaveProperty('receiverName');
    expect(body).not.toHaveProperty('receiverPhone');
    expect(body).not.toHaveProperty('province');
    expect(JSON.stringify(body)).not.toContain('张三');
  });

  it('手机号不匹配 → 404，措辞不给爆破者区分信号', async () => {
    const merchant = await createMerchant(app, prisma);
    const orderNo = await seedOrder(merchant.tenantId);

    const response = await http(app)
      .post('/api/v1/orders/guest-lookup')
      .set('x-tenant-subdomain', merchant.subdomain)
      .send({ orderNo, phone: '13911111111' })
      .expect(404);
    expect((response.body as { message?: string }).message).toContain(
      '订单不存在或信息不匹配',
    );
  });

  it('⚠️ 同 IP × 订单号失败 5 次后 429（防穷举手机号）', async () => {
    const merchant = await createMerchant(app, prisma);
    const orderNo = await seedOrder(merchant.tenantId);

    for (let i = 0; i < 5; i += 1) {
      await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .send({ orderNo, phone: '1390000000' + i })
        .expect(404);
    }
    // 第 6 次还没开始查库就被熔断
    await http(app)
      .post('/api/v1/orders/guest-lookup')
      .set('x-tenant-subdomain', merchant.subdomain)
      .send({ orderNo, phone: '13800000000' })
      .expect(429);
  });

  it('⚠️ 跨租户隔离：租户 A 的订单在租户 B 的子域名下查不到', async () => {
    const merchantA = await createMerchant(app, prisma);
    const merchantB = await createMerchant(app, prisma);
    const orderNo = await seedOrder(merchantA.tenantId);

    await http(app)
      .post('/api/v1/orders/guest-lookup')
      .set('x-tenant-subdomain', merchantB.subdomain)
      .send({ orderNo, phone: '13800000000' })
      .expect(404);
  });

  /**
   * ⚠️ 防爆破计数必须按「来源 IP × 订单号」隔离（P1：可信代理链）。
   *
   * 修复前 api 没有开 `trust proxy`，`request.ip` 恒等于 TCP 对端地址 ——
   * 生产上就是 Nginx / BFF 容器的 IP，所有来源共用一个计数桶，
   * 一个坏客户端就能把真实客户的查单入口锁死 10 分钟。
   *
   * 这里用 `x-forwarded-for` 模拟「可信代理层（Nginx / BFF）转发给 api 的头」：
   * - 单值 `1.2.3.4`：该客户端自己的 IP；
   * - `伪造值, 真实IP`：客户端自带伪造头、代理层追加了真实对端
   *   （Nginx 的 `$proxy_add_x_forwarded_for` 就是这个形状）。
   *
   * api 只信任一跳（`trust proxy = 1`）→ 取**最右**一项 = 真实 IP，
   * 客户端伪造的左端值无效。
   */
  describe('防爆破计数的来源隔离', () => {
    it('来源 A 连败 5 次后，来源 B 的第 1 次查询不应被连坐', async () => {
      const merchant = await createMerchant(app, prisma);
      const orderNo = await seedOrder(merchant.tenantId);

      for (let i = 0; i < 5; i += 1) {
        await http(app)
          .post('/api/v1/orders/guest-lookup')
          .set('x-tenant-subdomain', merchant.subdomain)
          .set('x-forwarded-for', '203.0.113.10')
          .send({ orderNo, phone: '1390000000' + i })
          .expect(404);
      }

      // 来源 A 自己第 6 次：仍然被限流
      await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', '203.0.113.10')
        .send({ orderNo, phone: '13800000000' })
        .expect(429);

      // 来源 B 第 1 次：不应被 A 连坐，仍是普通的「查不到」
      const response = await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', '203.0.113.20')
        .send({ orderNo, phone: '13911111111' })
        .expect(404);
      expect((response.body as { message?: string }).message).toContain(
        '订单不存在或信息不匹配',
      );
    });

    it('同一来源连败 5 次后，第 6 次仍被限流', async () => {
      const merchant = await createMerchant(app, prisma);
      const orderNo = await seedOrder(merchant.tenantId);

      for (let i = 0; i < 5; i += 1) {
        await http(app)
          .post('/api/v1/orders/guest-lookup')
          .set('x-tenant-subdomain', merchant.subdomain)
          .set('x-forwarded-for', '203.0.113.30')
          .send({ orderNo, phone: '1390000000' + i })
          .expect(404);
      }
      await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', '203.0.113.30')
        .send({ orderNo, phone: '13800000000' })
        .expect(429);
    });

    it('每次伪造不同的 x-forwarded-for 也绕不过限流', async () => {
      const merchant = await createMerchant(app, prisma);
      const orderNo = await seedOrder(merchant.tenantId);

      // 左端每次都变（客户端伪造），最右一项固定（代理层追加的真实对端）
      for (let i = 0; i < 5; i += 1) {
        await http(app)
          .post('/api/v1/orders/guest-lookup')
          .set('x-tenant-subdomain', merchant.subdomain)
          .set('x-forwarded-for', `198.51.100.${i}, 203.0.113.40`)
          .send({ orderNo, phone: '1390000000' + i })
          .expect(404);
      }
      await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', '198.51.100.99, 203.0.113.40')
        .send({ orderNo, phone: '13800000000' })
        .expect(429);
    });
  });

  it('畸形请求体（缺手机号）→ 400，不透传后端', async () => {
    const merchant = await createMerchant(app, prisma);
    await http(app)
      .post('/api/v1/orders/guest-lookup')
      .set('x-tenant-subdomain', merchant.subdomain)
      .send({ orderNo: 'SOME-ORDER-NO' })
      .expect(400);
  });

  /**
   * ⚠️ IP 维度的全局失败闸（安全审计 L6）。
   *
   * ## 补的是什么洞
   *
   * 订单号维度的防爆破是「来源 IP × 订单号」计数：**换一个订单号计数就归零**。
   * 订单号的随机部分（36 进制 10 位）不可穷举，所以攻击者只能拿
   * **已知或泄露的订单号**去猜手机号——而订单号恰恰是更容易泄露/被枚举的那一半
   * （日期前缀可枚举，订单号会出现在截图、聊天记录、客服工单里）。
   * 于是「一个 IP 轮换订单号持续猜手机号」这条路永远碰不到 5 次的阈值，
   * 防爆破等于没有。
   *
   * IP 维度补的就是这条绕过路径：同一来源 10 分钟内失败**总量**达到 30 次即熔断。
   */
  describe('IP 维度的全局失败闸（L6）', () => {
    it('同一来源换着订单号连续失败 → 第 31 次被熔断（IP 维度）', async () => {
      const merchant = await createMerchant(app, prisma);
      const ip = '203.0.113.60';

      // 前 30 次每次换一个订单号：订单号维度的计数每次都从 1 重新开始，
      // 永远碰不到「同一订单号 5 次」的阈值。
      for (let i = 0; i < IP_FAILURE_LIMIT; i += 1) {
        await http(app)
          .post('/api/v1/orders/guest-lookup')
          .set('x-tenant-subdomain', merchant.subdomain)
          .set('x-forwarded-for', ip)
          .send({
            orderNo: `${FIXTURE_MISSING_ORDER_PREFIX}${i}`,
            phone: FIXTURE_PHONE_MISMATCH,
          })
          .expect(404);
      }

      // 第 31 次：IP 维度熔断（与订单号维度同一措辞，不给爆破者区分信号）
      const response = await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', ip)
        .send({
          orderNo: `${FIXTURE_MISSING_ORDER_PREFIX}X`,
          phone: FIXTURE_PHONE_MISMATCH,
        })
        .expect(429);
      expect((response.body as { message?: string }).message).toContain(
        '尝试次数过多，请 10 分钟后再试',
      );
    });

    it('一个来源被 IP 维度熔断后，其他来源不受影响', async () => {
      const merchant = await createMerchant(app, prisma);
      const blockedIp = '203.0.113.61';
      const otherIp = '203.0.113.62';

      for (let i = 0; i < IP_FAILURE_LIMIT; i += 1) {
        await http(app)
          .post('/api/v1/orders/guest-lookup')
          .set('x-tenant-subdomain', merchant.subdomain)
          .set('x-forwarded-for', blockedIp)
          .send({
            orderNo: `${FIXTURE_MISSING_ORDER_PREFIX}ISO-${i}`,
            phone: FIXTURE_PHONE_MISMATCH,
          })
          .expect(404);
      }
      await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', blockedIp)
        .send({
          orderNo: `${FIXTURE_MISSING_ORDER_PREFIX}ISO-X`,
          phone: FIXTURE_PHONE_MISMATCH,
        })
        .expect(429);

      // 另一个来源的第 1 次查询不该被连坐
      const response = await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', otherIp)
        .send({
          orderNo: `${FIXTURE_MISSING_ORDER_PREFIX}ISO-OTHER`,
          phone: FIXTURE_PHONE_MISMATCH,
        })
        .expect(404);
      expect((response.body as { message?: string }).message).toContain(
        '订单不存在或信息不匹配',
      );
    });

    it('成功查询既不计入、也不清零 IP 维度的失败计数', async () => {
      const merchant = await createMerchant(app, prisma);
      const ip = '203.0.113.63';
      const orderNo = await seedOrder(merchant.tenantId, {
        receiverPhone: FIXTURE_PHONE_MATCH,
      });

      // 成功一次：不该占用失败额度
      await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', ip)
        .send({ orderNo, phone: FIXTURE_PHONE_MATCH })
        .expect(201);

      for (let i = 0; i < 15; i += 1) {
        await http(app)
          .post('/api/v1/orders/guest-lookup')
          .set('x-tenant-subdomain', merchant.subdomain)
          .set('x-forwarded-for', ip)
          .send({
            orderNo: `${FIXTURE_MISSING_ORDER_PREFIX}HALF-${i}`,
            phone: FIXTURE_PHONE_MISMATCH,
          })
          .expect(404);
      }

      // ⚠️ 再成功一次：不能把已累计的失败清零
      //    （否则攻击者用一组自己下单得到的合法组合就能反复重置配额）
      await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', ip)
        .send({ orderNo, phone: FIXTURE_PHONE_MATCH })
        .expect(201);

      for (let i = 0; i < 15; i += 1) {
        await http(app)
          .post('/api/v1/orders/guest-lookup')
          .set('x-tenant-subdomain', merchant.subdomain)
          .set('x-forwarded-for', ip)
          .send({
            orderNo: `${FIXTURE_MISSING_ORDER_PREFIX}HALF2-${i}`,
            phone: FIXTURE_PHONE_MISMATCH,
          })
          .expect(404);
      }

      // 累计 30 次失败 → 第 31 次被熔断
      await http(app)
        .post('/api/v1/orders/guest-lookup')
        .set('x-tenant-subdomain', merchant.subdomain)
        .set('x-forwarded-for', ip)
        .send({
          orderNo: `${FIXTURE_MISSING_ORDER_PREFIX}HALF-X`,
          phone: FIXTURE_PHONE_MISMATCH,
        })
        .expect(429);
    });
  });
});
