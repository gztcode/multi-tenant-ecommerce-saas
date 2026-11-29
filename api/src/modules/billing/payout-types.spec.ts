import { generatePayoutNo, isPayoutNoViolation } from './payout-types';

/**
 * 出款单号生成与「撞号识别」的单测。
 *
 * ⚠️ **为什么这两个函数要单独钉住**：它们是「撤回后重新申请」那条钱路径的
 *    守门人 —— 单号撞了必须**被识别**（换号重试），不能变成 500。
 *    历史事故：CI run 46255703365 的 e2e 就是「申请 → 撤回 → 再申请」
 *    两次建单落在同一秒 → 生成同一个单号 → 撞 `payouts_payoutNo_key`
 *    → P2002 逃逸 → 500。
 */

/** 造一个 Prisma 7 形状的 P2002（索引名在 `driverAdapterError` 里） */
function prisma7Violation(index: string): Error {
  return Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: '23505',
          originalMessage: `duplicate key value violates unique constraint "${index}"`,
          kind: 'UniqueConstraintViolation',
          constraint: { index },
          table: 'payouts',
        },
      },
      modelName: 'Payout',
      clientVersion: '7.10.1',
    },
  });
}

/** 造一个 Prisma 6 形状的 P2002（`meta.target` 是字段名数组） */
function prisma6Violation(target: string[]): Error {
  return Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
    meta: { target },
  });
}

describe('出款单号生成（generatePayoutNo）', () => {
  it('形状是 PAY + 14 位秒级时间戳 + 数字后缀（对外格式不变）', () => {
    const no = generatePayoutNo(new Date('2026-11-29T19:19:37.123Z'));
    expect(no).toMatch(/^PAY\d{14}\d+$/);
    expect(no.startsWith('PAY20261129191937')).toBe(true);
  });

  it('随机后缀是 8 位（空间 1e8）—— 旧实现只有 4 位（1e4）', () => {
    // ⚠️ **这条是本次事故的结构性回归护栏**：旧实现
    //    `Math.floor(Math.random() * 10000)` 只有 1e4 的空间，
    //    「同秒两次建单」撞号概率 1/10000 → 撤回再申请必撞。
    //    断言后缀位数是**确定性的**，不靠概率。
    const no = generatePayoutNo(new Date('2026-11-29T19:19:37.123Z'));
    const suffix = no.slice('PAY'.length + 14);
    expect(suffix).toHaveLength(8);
    expect(suffix).toMatch(/^\d{8}$/);
  });

  it('同一秒内连续两次不会撞号', () => {
    const now = new Date('2026-11-29T19:19:37.123Z');
    const first = generatePayoutNo(now);
    const second = generatePayoutNo(now);
    expect(second).not.toBe(first);
  });
});

describe('撞号识别（isPayoutNoViolation）', () => {
  it('认 Prisma 7 形状的单号索引（payouts_payoutNo_key）', () => {
    expect(isPayoutNoViolation(prisma7Violation('payouts_payoutNo_key'))).toBe(
      true,
    );
  });

  it('认 Prisma 6 形状的单号字段（meta.target = ["payoutNo"]）', () => {
    expect(isPayoutNoViolation(prisma6Violation(['payoutNo']))).toBe(true);
  });

  it('不认活跃周期单那条部分唯一索引（那是并发申请，要幂等返回）', () => {
    expect(
      isPayoutNoViolation(
        prisma7Violation('payouts_tenantId_period_kind_active_uniq'),
      ),
    ).toBe(false);
  });

  it('不认别的索引（payout_entries_entryId_key）', () => {
    expect(
      isPayoutNoViolation(prisma7Violation('payout_entries_entryId_key')),
    ).toBe(false);
  });

  it('非 P2002 一律 false', () => {
    expect(
      isPayoutNoViolation(Object.assign(new Error('boom'), { code: 'P2028' })),
    ).toBe(false);
    expect(isPayoutNoViolation(new Error('boom'))).toBe(false);
    expect(isPayoutNoViolation(null)).toBe(false);
    expect(isPayoutNoViolation(undefined)).toBe(false);
  });

  it('只有 code 没有 meta（认不出撞了什么）时返回 false —— 不猜', () => {
    // ⚠️ **宁可返回 false**：猜错会把「并发申请」误当成「撞号」，
    //    返回一张根本不存在的单。
    expect(
      isPayoutNoViolation(
        Object.assign(new Error('Unique constraint failed'), {
          code: 'P2002',
        }),
      ),
    ).toBe(false);
  });
});
