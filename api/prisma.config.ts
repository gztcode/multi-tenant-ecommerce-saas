import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { defineConfig } from 'prisma/config';

/**
 * Prisma 7 的配置入口。
 *
 * ⚠️ **Prisma 7 不再读 `package.json` 里的 `prisma` 字段**，`migrations.seed`
 *    必须写在这里，否则 `prisma db seed` 直接报「没有 seed 命令」。
 * ⚠️ **Prisma 7 的 CLI 也不再自动加载 `.env`** —— 用 Node 内置的
 *    `process.loadEnvFile`（Node 20.12+）自己加载，与 `src/load-env.ts`、
 *    `test/setup-e2e.ts` 的做法保持一致（仓库里没有 `dotenv` 依赖）。
 *    文件不存在就跳过：CI 与容器用的是真环境变量。
 * ⚠️ **必须在读 `process.env` 之前加载**，且 `.env` 不覆盖已有环境变量
 *    （`loadEnvFile` 的语义），所以 CI 里注入的 `DATABASE_URL` 优先。
 */
const envPath = resolve(__dirname, '.env');
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    // 与升级前 `package.json#prisma.seed` 逐字一致：seed 脚本本身是 CJS 编译的
    // NestJS 源码依赖，跑不了原生 ESM，必须显式指定模块格式。
    seed: 'ts-node --compiler-options {"module":"CommonJS"} prisma/seed.ts',
  },
  datasource: {
    // Prisma 7 起 schema 里不再允许写 `url`，连接串在这里给。
    // 允许为空：`prisma generate` / `prisma validate` 不需要连库；
    // `migrate deploy` / `db seed` 缺变量时由 Prisma 自己报清晰错误。
    url: process.env.DATABASE_URL ?? '',
  },
});
