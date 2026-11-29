import { uniqueViolationTargets } from './unique-constraint';

/**
 * Prisma 7 起客户端走驱动适配器，P2002 的错误形状变了：
 * 不再有 `meta.target`，索引名在 `meta.driverAdapterError.cause.constraint.index`。
 * 业务代码靠这里区分「撞的是哪个唯一约束」，形状认错会静默走错分支
 * （例如把「账单号撞了」当成「这个周期已经有账单」）。
 */
describe('uniqueViolationTargets', () => {
  it('Prisma 6：meta.target 是字段名数组', () => {
    expect(
      uniqueViolationTargets({
        code: 'P2002',
        meta: { target: ['tenantId', 'number'] },
      }),
    ).toEqual(['tenantId', 'number']);
  });

  it('Prisma 6：meta.target 是单个字符串（索引名）', () => {
    expect(
      uniqueViolationTargets({
        code: 'P2002',
        meta: { target: 'coupon_claims_coupon_customer_uniq' },
      }),
    ).toEqual(['coupon_claims_coupon_customer_uniq']);
  });

  it('Prisma 7：索引名在 driverAdapterError.cause.constraint.index', () => {
    expect(
      uniqueViolationTargets({
        code: 'P2002',
        meta: {
          modelName: 'Invoice',
          driverAdapterError: {
            name: 'DriverAdapterError',
            cause: {
              kind: 'UniqueConstraintViolation',
              constraint: { index: 'invoices_tenantId_number_key' },
            },
          },
        },
      }),
    ).toEqual(['invoices_tenantId_number_key']);
  });

  it('两种形状同时存在时都收进来', () => {
    expect(
      uniqueViolationTargets({
        code: 'P2002',
        meta: {
          target: ['tenantId', 'number'],
          driverAdapterError: {
            cause: { constraint: { index: 'invoices_tenantId_number_key' } },
          },
        },
      }),
    ).toEqual(['tenantId', 'number', 'invoices_tenantId_number_key']);
  });

  it('非 P2002 → 空数组（别的错误不该被当成唯一冲突）', () => {
    expect(uniqueViolationTargets(new Error('普通错误'))).toEqual([]);
    expect(
      uniqueViolationTargets({ code: 'P2025', meta: { target: ['x'] } }),
    ).toEqual([]);
  });

  it('meta 缺失 / 形状不认识 → 空数组，不抛异常', () => {
    expect(uniqueViolationTargets({ code: 'P2002' })).toEqual([]);
    expect(uniqueViolationTargets({ code: 'P2002', meta: null })).toEqual([]);
    expect(
      uniqueViolationTargets({ code: 'P2002', meta: { target: 42 } }),
    ).toEqual([]);
    expect(
      uniqueViolationTargets({
        code: 'P2002',
        meta: { target: [1, null, 'ok'] },
      }),
    ).toEqual(['ok']);
  });
});
