import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { TenantContextInterceptor } from '../src/modules/tenancy/tenant-context.interceptor';
import { TenantPrismaService } from '../src/common/tenant/tenant-prisma.service';
import { tenantContext } from '../src/common/tenant/tenant-context';
import { OrderTimeoutScanService } from '../src/modules/order/order-timeout-scan.service';
import { PaymentService } from '../src/modules/payment/payment.service';
import { http } from './helpers';
import { createMerchant, unique } from './merchant-fixture';

/** 假网关的共享密钥。测试里显式设置，确保与实现读到的是同一个值。 */
const FAKE_SECRET = 'fake-secret-order-timeout-scan';

/**
 * 兜底扫描的宽限期（毫秒）。
 *
 * 与实现的默认值一致：过期**不足**这么久订单不进候选，
 * 留给正常的延迟任务（delayed job）处理。
 */
const GRACE_MS = 60_000;

// ---- 响应体的类型收敛 ----
//
// supertest 的 response.body 是 any，直接访问字段会触发
// @typescript-eslint/no-unsafe-member-access。集中在这里做一次收敛。

interface OrderBody {
  id: string;
  orderNo: string;
  status: string;
  totalAmount: number;
  itemCount: number;
}

interface CouponBody {
  id: string;
  code: string;
}

interface MovementRow {
  type: string;
  quantity: number;
  orderId: string | null;
}

interface RedemptionRow {
  status: string;
  orderId: string | null;
}

interface CouponCountRow {
  reservedCount: number;
  usedCount: number;
  claimedCount: number;
}

/**
 * 订单支付超时的**兜底扫描** e2e。
 *
 * ## 它兜的是哪个洞
 *
 * 超时释放靠的是「下单后投一个延迟任务」。投递失败、进程在投递前后崩溃、
 * job 重试耗尽进失败队列、运维清空队列 —— 都会让订单永远卡在待支付，
 * 预占的库存与优惠券**永久回不来**，而且没有任何告警。
 *
 * 兜底扫描是第二条路：周期性地把「已过支付期限仍是待支付」的订单捡回来，
 * 复用同一套释放逻辑（`OrderTimeoutService.releaseExpiredOrder`）。
 *
 * ## 覆盖的护栏
 *
 * - 投递丢失 → 订单关闭、库存归还、优惠券释放并可再次使用
 * - 未过期 / 仍在宽限期内 → 不动
 * - 已支付 → 不动（**防止把刚付完的订单关掉**）
 * - 幂等：扫两次 / 并发扫两次，只释放一次
 */
describe('订单支付超时兜底扫描 (e2e)', () => {
  let app: INestApplication;
  let prisma: TenantPrismaService;
  let paymentService: PaymentService;
  let scan: OrderTimeoutScanService;

  beforeAll(async () => {
    // ⚠️ 假网关的开关与密钥必须在 AppModule 加载**之前**设好：
    // BullModule.forRoot 与 provider 的构造都在模块求值时发生。
    process.env.FAKE_PAYMENT_ENABLED = 'true';
    process.env.FAKE_PAYMENT_SECRET = FAKE_SECRET;
    // ⚠️ 后台定时扫描保持关闭（`test/setup.ts` 里设了
    //    `ORDER_TIMEOUT_SCAN_INTERVAL_MS=0`）：用例只跑**自己显式调用**的
    //    `scanOnce()`，「本轮释放了几单」才不会被后台那一轮搅乱。

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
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
    paymentService = app.get(PaymentService);
    scan = app.get(OrderTimeoutScanService);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.FAKE_PAYMENT_ENABLED;
    delete process.env.FAKE_PAYMENT_SECRET;
    // 还原成 setup.ts 的「关掉定时扫描」，别影响同进程后续文件的 app 实例
    process.env.ORDER_TIMEOUT_SCAN_INTERVAL_MS = '0';
  });

  /** 在指定租户上下文里执行一段逻辑（测试代码在 HTTP 请求之外，没有上下文） */
  function asTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    return tenantContext.run({ tenantId, userId: null, role: null }, async () =>
      fn(),
    );
  }

  // ============================================================
  // 夹具
  // ============================================================

  async function publishSku(
    token: string,
    name: string,
    price = 1000,
  ): Promise<string> {
    const created = await http(app)
      .post('/api/v1/catalog/products')
      .set('authorization', `Bearer ${token}`)
      .send({ name, slug: `p-${unique()}` })
      .expect(201);
    const productId = (created.body as { id: string }).id;

    const matrix = await http(app)
      .put(`/api/v1/catalog/products/${productId}/specs`)
      .set('authorization', `Bearer ${token}`)
      .send({
        version: 1,
        specs: [{ name: '规格', values: [{ value: '默认' }] }],
      })
      .expect(200);
    const skuId = (matrix.body as { skus: Array<{ id: string }> }).skus[0].id;

    await http(app)
      .patch(`/api/v1/catalog/products/${productId}/skus/${skuId}`)
      .set('authorization', `Bearer ${token}`)
      .send({ price })
      .expect(200);

    await http(app)
      .patch(`/api/v1/catalog/products/${productId}`)
      .set('authorization', `Bearer ${token}`)
      .send({ status: 'PUBLISHED' })
      .expect(200);

    return skuId;
  }

  async function stockIn(
    token: string,
    skuId: string,
    quantity: number,
  ): Promise<void> {
    await http(app)
      .post('/api/v1/inventory/adjustments')
      .set('authorization', `Bearer ${token}`)
      .send({ skuId, type: 'ADJUST_IN', quantity })
      .expect(201);
  }

  async function registerCustomer(
    subdomain: string,
  ): Promise<{ token: string; userId: string }> {
    const response = await http(app)
      .post('/api/v1/auth/register/customer')
      .set('x-tenant-subdomain', subdomain)
      .send({
        email: `customer-${unique()}@example.test`,
        password: 'Passw0rd-Test',
        displayName: '测试顾客',
      })
      .expect(201);
    const body = response.body as { accessToken: string; user: { id: string } };
    return { token: body.accessToken, userId: body.user.id };
  }

  async function createAddress(token: string): Promise<string> {
    const created = await http(app)
      .post('/api/v1/addresses')
      .set('authorization', `Bearer ${token}`)
      .send({
        receiver: '张三',
        phone: '13800000000',
        province: '浙江省',
        city: '杭州市',
        district: '西湖区',
        detail: '文一西路 100 号',
      })
      .expect(201);
    return (created.body as { id: string }).id;
  }

  /** 商家建一张券 */
  async function createCoupon(token: string): Promise<CouponBody> {
    const created = await http(app)
      .post('/api/v1/merchant/coupons')
      .set('authorization', `Bearer ${token}`)
      .send({
        code: `C-${unique()}`,
        name: '测试券',
        value: 1000,
        minAmount: 0,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date(Date.now() + 86_400_000).toISOString(),
      })
      .expect(201);
    return created.body as CouponBody;
  }

  /** 消费者领券 */
  async function claimCoupon(token: string, couponId: string): Promise<void> {
    await http(app)
      .post('/api/v1/coupons/claim')
      .set('authorization', `Bearer ${token}`)
      .send({ couponId })
      .expect(200);
  }

  /** 下单 */
  function placeOrder(
    token: string,
    payload: {
      addressId: string;
      items: Array<{ skuId: string; quantity: number }>;
      couponId?: string;
    },
  ) {
    return http(app)
      .post('/api/v1/orders')
      .set('authorization', `Bearer ${token}`)
      .send(payload);
  }

  /** 读某个 SKU 当前的库存 */
  async function readStock(tenantId: string, skuId: string): Promise<number> {
    return asTenant(tenantId, async () => {
      const sku = await prisma.sku.findFirst({ where: { id: skuId } });
      return sku?.stock ?? -1;
    });
  }

  /** 读某个 SKU 的全部流水 */
  async function readMovements(
    tenantId: string,
    skuId: string,
  ): Promise<MovementRow[]> {
    return asTenant(tenantId, () =>
      prisma.inventoryMovement.findMany({
        where: { skuId },
        orderBy: { createdAt: 'asc' },
      }),
    );
  }

  /** 读订单 */
  async function readOrder(
    tenantId: string,
    orderNo: string,
  ): Promise<{ id: string; status: string; closedAt: Date | null }> {
    return asTenant(tenantId, async () => {
      const rows = await prisma.order.findMany({ where: { orderNo } });
      return rows[0];
    });
  }

  /** 读券的三个计数字段（租户作用域内） */
  async function readCouponCounts(
    tenantId: string,
    couponId: string,
  ): Promise<CouponCountRow> {
    return asTenant(tenantId, async () => {
      const row = await prisma.coupon.findFirst({ where: { id: couponId } });
      return {
        reservedCount: row?.reservedCount ?? -1,
        usedCount: row?.usedCount ?? -1,
        claimedCount: row?.claimedCount ?? -1,
      };
    });
  }

  /** 读券的核销记录（租户作用域内） */
  async function readRedemptions(
    tenantId: string,
    couponId: string,
  ): Promise<RedemptionRow[]> {
    return asTenant(tenantId, () =>
      prisma.couponRedemption.findMany({
        where: { couponId },
        orderBy: { createdAt: 'asc' },
      }),
    );
  }

  /**
   * 把订单的支付期限改到**指定时间点**。
   *
   * ⚠️ 这就是「投递丢失」的模拟方式：**不投延迟任务**，
   *    直接把订单自己的支付期限推到过去 —— 队列里不会有任何 job
   *    来关这一单，只能靠兜底扫描。
   */
  async function setPayExpiresAt(
    tenantId: string,
    orderNo: string,
    at: Date,
  ): Promise<void> {
    await asTenant(tenantId, () =>
      prisma.order.updateMany({
        where: { orderNo },
        data: { payExpiresAt: at },
      }),
    );
  }

  /** 造一个「商家 + 商品 + 库存 + 顾客 + 地址」的标准场景 */
  async function prepareShop(options?: {
    quantity?: number;
    stock?: number;
    coupon?: boolean;
  }): Promise<{
    merchant: Awaited<ReturnType<typeof createMerchant>>;
    customerToken: string;
    skuId: string;
    addressId: string;
    couponId: string | null;
  }> {
    const merchant = await createMerchant(app, prisma);
    const skuId = await publishSku(merchant.token, '会超时的商品', 1000);
    await stockIn(merchant.token, skuId, options?.stock ?? 10);
    const customer = await registerCustomer(merchant.subdomain);
    const addressId = await createAddress(customer.token);
    let couponId: string | null = null;
    if (options?.coupon) {
      const coupon = await createCoupon(merchant.token);
      await claimCoupon(customer.token, coupon.id);
      couponId = coupon.id;
    }
    return {
      merchant,
      customerToken: customer.token,
      skuId,
      addressId,
      couponId,
    };
  }

  // ============================================================
  // 用例
  // ============================================================

  it('投递丢失的订单：兜底扫描关掉它，库存归还、优惠券释放并可再次使用', async () => {
    const { merchant, customerToken, skuId, addressId, couponId } =
      await prepareShop({ quantity: 2, coupon: true });
    expect(couponId).not.toBeNull();

    const placed = await placeOrder(customerToken, {
      addressId,
      items: [{ skuId, quantity: 2 }],
      couponId: couponId as string,
    }).expect(201);
    const order = placed.body as OrderBody;

    // 下单后：库存被预占 2（10 → 8），券被预占
    expect(await readStock(merchant.tenantId, skuId)).toBe(8);
    const before = await readCouponCounts(
      merchant.tenantId,
      couponId as string,
    );
    expect(before.reservedCount).toBe(1);

    // ⚠️ **模拟投递丢失**：把支付期限推到「过期且已过宽限期」，
    //    但**不投任何延迟任务** —— 队列里不会有 job 来关这一单。
    await setPayExpiresAt(
      merchant.tenantId,
      order.orderNo,
      new Date(Date.now() - (GRACE_MS + 60_000)),
    );

    const result = await scan.scanOnce();
    expect(result.scanned).toBeGreaterThanOrEqual(1);
    expect(result.released).toBeGreaterThanOrEqual(1);
    expect(result.failed).toBe(0);

    // 订单被关掉
    const row = await readOrder(merchant.tenantId, order.orderNo);
    expect(row.status).toBe('CLOSED');
    expect(row.closedAt).not.toBeNull();

    // ⚠️ 查库确认库存被还回去了（10，不是 8）
    expect(await readStock(merchant.tenantId, skuId)).toBe(10);
    const movements = await readMovements(merchant.tenantId, skuId);
    expect(movements.filter((m) => m.type === 'RELEASE')).toHaveLength(1);

    // 优惠券的核销被释放，预占计数归零
    const redemptions = await readRedemptions(
      merchant.tenantId,
      couponId as string,
    );
    expect(redemptions).toHaveLength(1);
    expect(redemptions[0].status).toBe('RELEASED');
    const after = await readCouponCounts(merchant.tenantId, couponId as string);
    expect(after.reservedCount).toBe(0);
    expect(after.usedCount).toBe(0);

    // 券可以再次使用：再下一单成功
    await placeOrder(customerToken, {
      addressId,
      items: [{ skuId, quantity: 1 }],
      couponId: couponId as string,
    }).expect(201);
  });

  it('还在支付期限内的订单：兜底扫描不动它', async () => {
    const { merchant, customerToken, skuId, addressId } = await prepareShop();

    const placed = await placeOrder(customerToken, {
      addressId,
      items: [{ skuId, quantity: 2 }],
    }).expect(201);
    const order = placed.body as OrderBody;

    const result = await scan.scanOnce();
    // 连候选都不该进：查询里的 `payExpiresAt < cutoff` 把它挡在门外，
    // 而不是进到逐单循环里再靠 `releaseExpiredOrder` 兜住
    expect(result.scanned).toBe(0);
    expect(result.released).toBe(0);

    // 订单还在待支付
    const row = await readOrder(merchant.tenantId, order.orderNo);
    expect(row.status).toBe('PENDING_PAYMENT');
    expect(row.closedAt).toBeNull();

    // 库存仍在预占（8），没有被还回去
    expect(await readStock(merchant.tenantId, skuId)).toBe(8);
    const movements = await readMovements(merchant.tenantId, skuId);
    expect(movements.filter((m) => m.type === 'RELEASE')).toHaveLength(0);
  });

  it('刚过期但还在宽限期内：兜底扫描不动它', async () => {
    const { merchant, customerToken, skuId, addressId } = await prepareShop();

    const placed = await placeOrder(customerToken, {
      addressId,
      items: [{ skuId, quantity: 2 }],
    }).expect(201);
    const order = placed.body as OrderBody;

    // 只过期了 10 秒，还在宽限期内 —— 留给正常的延迟任务
    await setPayExpiresAt(
      merchant.tenantId,
      order.orderNo,
      new Date(Date.now() - 10_000),
    );

    const result = await scan.scanOnce();
    expect(result.scanned).toBe(0);
    expect(result.released).toBe(0);

    const row = await readOrder(merchant.tenantId, order.orderNo);
    expect(row.status).toBe('PENDING_PAYMENT');
    expect(await readStock(merchant.tenantId, skuId)).toBe(8);
  });

  it('已支付的订单：兜底扫描不动它', async () => {
    const { merchant, customerToken, skuId, addressId } = await prepareShop();

    const placed = await placeOrder(customerToken, {
      addressId,
      items: [{ skuId, quantity: 2 }],
    }).expect(201);
    const order = placed.body as OrderBody;

    // ⚠️ 先建一笔支付单，再走真实的支付流转（转 PAID + 记 DEDUCT 流水）
    await http(app)
      .post(`/api/v1/orders/${order.orderNo}/pay`)
      .set('authorization', `Bearer ${customerToken}`)
      .expect(201);
    await paymentService.applyEvent(
      {
        provider: 'fake',
        channel: 'fake',
        eventId: `evt-${unique()}`,
        providerTxnId: `txn-${unique()}`,
        referenceNo: order.orderNo,
        amount: order.totalAmount,
        success: true,
      },
      merchant.tenantId,
    );

    // ⚠️ **把支付期限推到过去**：延迟任务这时才触发就会「误伤」已支付订单。
    //    兜底扫描必须靠状态条件挡住它。
    await setPayExpiresAt(
      merchant.tenantId,
      order.orderNo,
      new Date(Date.now() - (GRACE_MS + 60_000)),
    );

    const result = await scan.scanOnce();
    expect(result.released).toBe(0);

    const row = await readOrder(merchant.tenantId, order.orderNo);
    expect(row.status).toBe('PAID');
    // 库存是**售出**（8），不是被还回去（10）
    expect(await readStock(merchant.tenantId, skuId)).toBe(8);
    const movements = await readMovements(merchant.tenantId, skuId);
    expect(movements.filter((m) => m.type === 'RELEASE')).toHaveLength(0);
    expect(movements.filter((m) => m.type === 'DEDUCT')).toHaveLength(1);
  });

  it('幂等：扫两次只释放一次', async () => {
    const { merchant, customerToken, skuId, addressId } = await prepareShop();

    const placed = await placeOrder(customerToken, {
      addressId,
      items: [{ skuId, quantity: 2 }],
    }).expect(201);
    const order = placed.body as OrderBody;
    await setPayExpiresAt(
      merchant.tenantId,
      order.orderNo,
      new Date(Date.now() - (GRACE_MS + 60_000)),
    );

    const first = await scan.scanOnce();
    expect(first.released).toBeGreaterThanOrEqual(1);
    expect(await readStock(merchant.tenantId, skuId)).toBe(10);

    // 第二轮：订单已经是 CLOSED，不再是候选
    const second = await scan.scanOnce();
    expect(second.released).toBe(0);
    expect(await readStock(merchant.tenantId, skuId)).toBe(10);
    const movements = await readMovements(merchant.tenantId, skuId);
    expect(movements.filter((m) => m.type === 'RELEASE')).toHaveLength(1);
  });

  it('并发两轮扫描只释放一次（多副本语义）', async () => {
    const { merchant, customerToken, skuId, addressId } = await prepareShop();

    const placed = await placeOrder(customerToken, {
      addressId,
      items: [{ skuId, quantity: 2 }],
    }).expect(201);
    const order = placed.body as OrderBody;
    await setPayExpiresAt(
      merchant.tenantId,
      order.orderNo,
      new Date(Date.now() - (GRACE_MS + 60_000)),
    );

    const [a, b] = await Promise.all([scan.scanOnce(), scan.scanOnce()]);
    // 条件更新保证只有一个赢家：加起来只释放一次
    expect(a.released + b.released).toBe(1);

    const row = await readOrder(merchant.tenantId, order.orderNo);
    expect(row.status).toBe('CLOSED');
    expect(await readStock(merchant.tenantId, skuId)).toBe(10);
    const movements = await readMovements(merchant.tenantId, skuId);
    expect(movements.filter((m) => m.type === 'RELEASE')).toHaveLength(1);
  });
});
