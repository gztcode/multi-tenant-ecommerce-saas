import { availableParallelism } from 'node:os';

import { PrismaPg } from '@prisma/adapter-pg';

/**
 * 创建 Prisma 的 PostgreSQL 驱动适配器（Prisma 7 起必须显式传入）。
 *
 * ⚠️ **Prisma 7 移除了内置的 Rust 查询引擎**，`new PrismaClient()` 不再自己读
 *    `DATABASE_URL`，连接交给驱动适配器。所有实例化点（应用、seed、脚本、
 *    测试）都走这里，避免各写一份连接串解析。
 * ⚠️ **连接池上限对齐 Prisma 6 的默认值**（`CPU 数 × 2 + 1`）。`pg` 自己的
 *    默认是 10；不显式设置的话，e2e 里一个进程内多个 client 叠加会把
 *    PostgreSQL 连接数顶高，也会让 `tx-boundary-scanner` 依赖的「连接池很小
 *    时并发事务互相等死」场景失真。
 */
export function createPrismaAdapter(
  connectionString: string | undefined = process.env.DATABASE_URL,
): PrismaPg {
  if (!connectionString) {
    throw new Error(
      '缺少 DATABASE_URL，无法创建 Prisma 的 PostgreSQL 驱动适配器。请先加载 .env 或注入环境变量。',
    );
  }

  return new PrismaPg({
    connectionString,
    max: availableParallelism() * 2 + 1,
  });
}
