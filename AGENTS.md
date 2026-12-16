# AGENTS.md

多租户电商 SaaS 单仓：NestJS API + 三个 Next.js 16 应用 + Docker/Nginx。
三个前端从阶段 7c 起共用 `packages/frontend-shared`（`@ecom/frontend-shared`），
阶段 11b 起**是 npm workspaces**（仓库根一份 package.json + lockfile）。
本文件只记录「看文件名和框架文档看不出来、但一踩就错」的事。

## 布局与入口

| 目录 | 说明 | 端口 |
|------|------|------|
| `api/` | NestJS 12 + Prisma 7 + PostgreSQL 16；全局前缀 `/api/v1`，Swagger 在 `/api/docs` | 3000 |
| `storefront/` | 消费者店铺前台（按子域名区分店铺） | 3001 |
| `merchant-admin/` | 商家后台（中心域名，无店铺子域名） | 3002 |
| `platform-admin/` | 平台超管后台 | 3003 |
| `infra/` | compose 全栈 + Nginx（:80）；网关按 Host 路由并注入 `X-Tenant-Subdomain` | 80 |

- **npm workspaces（阶段 11b）**：仓库根一次 `npm install` 装全部；根 `package-lock.json`
  是唯一 lockfile。跑单端用 `npm test --workspace api` / `npm run build --workspace storefront`，
  或进子目录直接跑脚本（二进制沿目录树向上解析到根 `node_modules/.bin`）。
  Docker 构建的 context 全部是**仓库根**（api 也要根 lockfile），见各 Dockerfile 注释。
- **`packages/frontend-shared` 是 workspace 符号链接**（`node_modules/@ecom/frontend-shared`）。
  三端各有一份薄壳 `src/lib/*.ts` 只做 `export * from '@ecom/frontend-shared/...'`，
  **逻辑改动写共享包，不要写薄壳**。
- 本机标准端口被占用，固定使用：PostgreSQL **15432**、Redis **16380**、MinIO **19000**（控制台 19001）。
- `tools/push-via-api.mjs`：本机 `github.com:443` 常不可达，`git push` 超时时改用
  `GH_TOKEN=$(gh auth token) node tools/push-via-api.mjs <本地分支> <远端分支>`。
  ⚠️ **但中文分支名（如 `gzt/电商项目`）会让它失败** —— 脚本用
  `gh api --method POST ... --input -` 传 body，`gh` 的参数编码对中文分支名出错
  （报 422 / 打印字节数组）。**带中文分支名时改用 `tools/push-via-api-curl.mjs`**
  （curl 直连 API，JSON body 与 URL 都按 UTF-8 原样传）。
  ⚠️ **父提交必须是远端已存在的 SHA** —— 本地 `main` 往往比 `origin/main` 多几个
  提交，用本地 SHA 当父会报 422 `Parent SHA does not exist`。用
  `BASE_COMMIT=$(gh api repos/<repo>/commits/main --jq .sha)`。

## 先读什么

- `docs/requirements/archive/specs/*-design.md` + `docs/requirements/archive/plans/*.md`
  是各阶段真实的设计、计划与验收记录（索引见 `docs/requirements/archive/README.md`）；
  最近一次已完成的是 **阶段 11「可观测性与生产部署加固」**（2026-11-07，
  验收见 `docs/requirements/archive/plans/2026-11-07-plan-11-observability-deploy-acceptance.md`）。
  新需求按 [`docs/requirements/TEMPLATE.md`](docs/requirements/TEMPLATE.md) 立文档，
  再按「design → plan（勾选式 Task）→ 代码 → acceptance 记录」推进。
- **每个 plan 开头的 §0「全局约定 / 动手前必须知道」优先于直觉**，里面有失败注入、定向 lint、迁移手写等纪律。
- `README.md` 现在只留简介 / 技术栈 / 目录结构 / 快速开始 / 文档索引；主题细节在 `docs/`
  （开发与测试见 `docs/development.md`，数据模型与迁移见 `docs/database.md`）。
  **数字会随提交漂移**，以 `git log`、最新 plan/acceptance、`package.json`、`vitest.config.ts` 为准。

## 命令

```bash
# 起后端依赖（本机开发）；e2e 的媒体套件会真实上传，必须带 minio
# --wait 等健康检查通过，避免下一条 CREATE DATABASE 抢在 postgres 就绪前执行
cd infra && docker compose up -d --wait postgres redis minio

# 仅首次：compose 只建开发库，测试库要手动建（已存在会报 already exists，可忽略）
docker exec -i ecommerce-postgres psql -U ecommerce -d postgres \
  -c "CREATE DATABASE ecommerce_test;"

# 依赖：仓库根一次装完（workspaces）
npm install

# api（.env 已存在时不要覆盖，里面有本机 DATABASE_URL_TEST 等配置）
cd api && { [ -f .env ] || cp .env.example .env; }
npm run prisma:deploy && npm run prisma:seed   # 首次
npm run start:dev

# 三个前端各开一个终端（同样只在 .env 不存在时复制）
cd storefront     && ([ -f .env ] || cp .env.example .env) && npm run dev   # 3001
cd merchant-admin && ([ -f .env ] || cp .env.example .env) && npm run dev   # 3002
cd platform-admin && ([ -f .env ] || cp .env.example .env) && npm run dev   # 3003

# 浏览器级 e2e（Playwright，独立库 ecommerce_browser，见 e2e-browser/playwright.config.ts）
npm test --workspace @ecom/browser-e2e

# 全栈容器
cd infra && docker compose up -d --build
```

### 测试 / 校验

| 目的 | 命令 |
|------|------|
| api 单测（会先把迁移跑到测试库） | `cd api && npm test` |
| api 单测（跳过迁移） | `cd api && npx jest --passWithNoTests` |
| api 单个单测 | `cd api && npx jest src/modules/billing/settlement.service.spec.ts` |
| api e2e 全量 | `cd api && npm run test:e2e` |
| api e2e 覆盖率 | `cd api && npm run test:cov:e2e` |
| api 单个 e2e | `cd api && npx jest --config test/jest-e2e.json --runInBand test/payment.e2e-spec.ts` |
| api 类型检查 | `cd api && npx tsc --noEmit`（**没有 typecheck script**） |
| 前端单测 / 单个用例 | `cd <app> && npm test`；单个用例：`cd <app> && npx vitest run test/lib/api-client.test.ts` |
| 前端类型检查 | `cd <app> && npx tsc --noEmit` |
| 前端构建 / lint | `cd <app> && npm run build` / `npm run lint` |

- 后端用 **Jest 30**（单测 `api/src/**/*.spec.ts`，e2e `api/test/**/*.e2e-spec.ts`）；前端用 **Vitest 5**。不要混用 runner（版本以各 `package.json` 为准）。
- e2e 在进程内 `Test.createTestingModule(AppModule)` 启动，**不需要另起 api 服务**，但需要测试库、Redis 和 MinIO
  可用（媒体 e2e 会真实 PUT 到 `localhost:19000`）。
- e2e **必须串行**（`test:e2e` / `test:cov:e2e` 均已带 `--runInBand`）：所有文件共享同一个测试库和 Redis 队列，
  并行会互相污染。
- `globalSetup` 每轮只清一次库/队列；文件之间不清理。涉及全局数据的 spec 要自己 reset fixture
  （参考 `api/test/payout-fixture.ts` 的 `resetPayoutData()`）。造商家用 `api/test/merchant-fixture.ts` 的 `createMerchant()` / `unique()`。
- 前端测试放在**顶层 `test/`**（`src/` 之外），避免被 `next build` 编译。Route Handler 测试直接 import 并传 `new Request(...)`，
  一般不需要 jsdom；组件测试在文件头用 `// @vitest-environment jsdom` 逐文件切换。
- `vitest.config.ts` 里两处**不要删**：根级 `esbuild: { jsx: 'automatic' }`（否则组件测试报 `React is not defined`），
  以及 `'server-only'` 的空模块 alias（否则 next-auth 在 node 环境 import 就炸）。`globals: false`，RTL 的 cleanup 在 `test/setup.ts` 手动注册。

## 环境与数据安全

- 所有后端测试读 `api/.env` 的 **`DATABASE_URL_TEST`**（开发库是 `DATABASE_URL`）。e2e 的 globalSetup 会对它
  `migrate deploy` → **truncate 所有业务表** → 清 `bull-e2e:*` Redis key → seed。**指错库就是数据灾难。**
- `ecommerce_test` 不会由 compose 自动创建；新环境先执行上面的 `CREATE DATABASE`，否则首次 `npm test`
  会在 `migrate deploy` 报 P1003（database does not exist）。
- e2e 使用 `BULLMQ_PREFIX=bull-e2e` 与开发队列隔离；**不要删 `bull:*`**。历史结论：跑 e2e 不需要停 api 容器。
- 手工验收假支付/假出款网关时，api 必须用 `NODE_ENV=development` 跑。compose 默认 `NODE_ENV=production`；
  在 production 下打开 `FAKE_PAYMENT_ENABLED` / `FAKE_PAYOUT_ENABLED` 会被 `assertSecureConfig`
  **拒绝启动**。⚠️ 但**开关关着也起不来**：compose 自带 production 姿态 + 占位密钥/默认 DB 密码，
  阶段 9 的凭据校验同样拒绝 → 用假网关联调只能走本机 `npm run start:dev`（见 `docs/deployment.md` 附录 A「本机全栈容器」）。
- 假出款网关的渠道流水只存在**进程内存**，重启容器即丢；不要用它造跨重启的验收数据。
- `infra/docker-compose.yml` 里的 `JWT_SECRET` / `AUTH_SECRET` 是明文固定值，仅供本机开发。

## 不可违反的约定

- **租户隔离靠 Prisma extension**（`api/src/common/tenant/`）。新增带 `tenantId` 的模型必须登记到
  `tenant-models.ts`；启动时会扫 schema，漏登记直接启动失败。
- **Prisma 7 起 `new PrismaClient()` 必须显式传驱动适配器**：统一用
  `new PrismaClient({ adapter: createPrismaAdapter() })`（`api/src/common/db/prisma-adapter.ts`）。
  配置入口是 `api/prisma.config.ts`（schema 路径 / 迁移目录 / seed / `datasource.url`）；
  schema 里**不许**再写 `datasource.url`，CLI **不自动读 `.env`**。详见 `docs/database.md`。
- 租户作用域模型上 **`findUnique` / `findUniqueOrThrow` / `update` / `delete` / `upsert` 会被拒绝**
  （唯一条件无法可靠附加 tenantId）。改用 `findFirst` / `updateMany` / `deleteMany` 等。
  软删模型（Product / Sku / Category / Media / Address 等）上 `delete` / `deleteMany` 也会被拒，
  改用 `updateMany` 写 `deletedAt`；禁止用 `updateMany` 把 `deletedAt` 置回 `null` 来复活记录。
- **`tenantContext.run(...)` 的回调必须是 `async` 函数**。Prisma（6/7）返回 thenable，同步回调会让
  AsyncLocalStorage 在 SQL 执行时丢上下文 → 隔离**静默失效**，不报错。
- 跨租户读一律 `tenantContext.run(platformScope(), ...)`；队列/定时任务没有上下文，必须用 `runForTenant()` 显式重建。
- **`modules/billing` 绝对不能 import `modules/payment`**：会形成 `order → billing → payment → order` 的循环依赖，
  NestJS 启动直接报错。依赖方向只能是 `order → billing`、`payment → billing`；渠道契约放 `common/payment/`（`@Global`）。
- **子域名不是凭证**：匿名请求的租户来自网关注入的 `X-Tenant-Subdomain` 或 Host，客户端可伪造；
  访问控制只能靠认证与 RBAC。商家/平台后台登录**不带** `x-tenant-subdomain`，storefront 带。
  登录 `scope` 必须与入口一致：`MERCHANT` / `CUSTOMER` / `PLATFORM`，写错只会得到「密码错误」。
- **前端不直连后端**：api 没开 CORS。浏览器写操作一律走同源 `app/api/**/route.ts` 中转；中转路由用服务端
  session 里的 accessToken 调后端，并**重建请求体白名单**（未知字段丢弃，批量 ids 上限 200），不要把 body 原样透传。
- 客户端组件不能调 `auth()` / `apiFetchAuthed`（只能在服务端请求作用域调用）；客户端用 `signIn` / `signOut`。
- **金额一律整数分**（`merchant_receipts.amount` 带符号，退款为负，求和不要取绝对值）；只在展示层用
  `lib/money.ts` 的 `centsToYuan` / `yuanToCents` 换算。`yuanToCents` 只接受最多两位小数，非法输入返回 `null`。
- **落库时刻用 `prisma.databaseNow()`，不要用 `new Date()`**；唯一例外是假网关进程内的 `executedAt`。
- 订单状态流转必须用**条件更新**（把 `from` 状态放进 `updateMany.where`，按受影响行数判定赢家）；
  改状态与动库存必须**同一个事务**。库存流水三种：`RESERVE` / `RELEASE` / `DEDUCT`（支付成功不动库存）。
- **事务回调内不许借第二条连接**（阶段 10）：`$transaction(async (tx) => ...)` 会**独占一条连接**
  直到回调返回，回调内（含**经方法转调**）再用 `this.prisma` 就得**再借一条** → 连接池小时
  （GitHub 2 核 runner 上 Prisma 默认池 = CPU×2+1 = 5）并发写路径互相等死，
  先报 `P2024`，外层事务随后超时报 `P2028`。
  改法：方法接受**可选客户端参数**（`client: PrismaTransaction | TenantPrismaService = this.prisma`），
  事务内显式传 `tx`；事务外的既有调用点不用改。
  ⚠️ **Prisma 的租户扩展会应用到事务客户端** —— `tx` 上照样按上下文解析作用域，
  平台作用域（`tenantContext.run(platformScope(), ...)`）在 tx 上同样生效，
  所以「平台券查询必须留在事务外」是**错的**（`coupon.service.ts` 的 `findClaimableCoupon` 早就在用 tx 查平台券）。
  护栏：`api/src/common/db/tx-boundary-scanner.spec.ts` 扫全仓，新增违规即 CI 红；
  `cd api && npm run scan:tx-boundary` 看当前清单。豁免必须写明理由（`tx-boundary-exemptions.ts`），
  锚点用「文件 + 方法名 + 表达式」，**不用行号**（会漂移）。
- **出款单号会撞**：出款单号 = `PAY` + 14 位秒级时间戳 + 8 位随机数，
  `payouts.payoutNo` 上是**全局**唯一索引。同一秒里建两张单就可能撞号
  （「申请 → 撤回 → 再申请」两次建单常常落在同一秒，而撤回只改状态、**旧行还在表里**）。
  撞号**必须换号重试**（`PayoutStateService.apply` 的重试循环；靠 `isPayoutNoViolation` 区分
  「撞单号」与「撞活跃周期单那条部分唯一索引」，它同时认 Prisma 6 的 `meta.target`
  与 Prisma 7 的 `meta.driverAdapterError.cause.constraint.index`）——
  **不要把 P2002 原样抛出**，那会变成钱路径上的 500。
  同类的 `generateStatementNo` / `generateInvoiceNumber` 已有重试循环，但随机后缀仍只有 4 位。
- 文案、注释、测试名、commit message 一律**简体中文**；commit 用中文 conventional commits
  （`feat(api): ...` / `fix(front): ...`）。**在 feature 分支提交 → 开 PR，PR 必过 9 个 CI job**
  才能合并（见下一节「PR 与合并闸门」）；docs 改动单独 commit 提交。

## PR 与合并闸门

- **提交路径**：feature 分支提交 → 开 PR → **9 个 job 全过**（SKIP 不算过，见下）→ 合并。
  不再往长期分支（如 `gzt/电商项目`）直接提交。
- **PR 模板**（[`.github/pull_request_template.md`](.github/pull_request_template.md)）共六节，
  其中**四节必填**：`变更内容`、`为什么`、`文档影响`、`验证`；`影响面` 勾选与 `回滚方式` 同样不能留空。
  **`文档影响` 删掉或整节留空 = 不可合并**，只改测试 / CI 也必须写一句「仅工程内部，无需文档」。
  标题用中文 conventional commits 前缀（`feat` / `fix` / `docs` / `chore` / `ci` …）。
- **文档影响映射**（判断标准只有一条：读者只按现有文档操作会不会做错）：

  | 改动类型 | 必须更新 |
  |---------|---------|
  | 新增 / 修改 / 删除 API 端点 | `docs/architecture.md` 的端点或能力清单；清单未建立时在 PR 正文写清，并在 `docs/requirements/backlog.md` 挂一条「能力清单补齐」 |
  | 新增 / 修改环境变量 | `docs/deployment.md` §3「密钥与配置」+ 对应 `.env.example`（`infra/`、`api/`、三个前端各自一份） |
  | 新增 / 修改周期任务、队列、指标 | `docs/architecture.md`（调度周期、队列名、指标名与含义） |
  | 行为口径变更（业务规则、默认值、阈值） | `docs/requirements/backlog.md` 记录裁决，`docs/deployment.md` / `docs/database.md` 同步 |
  | 仅改测试 / CI | 无需文档，但 PR 的「文档影响」仍要写「仅工程内部，无需文档」 |

  死链检查只能证明链接没断，**证明不了「行为变了文档没跟」**，别拿 docs-links 绿当文档影响已确认。
- **9 个 CI job**（`.github/workflows/ci.yml`）：`api`（tsc + 全量 lint + `test:cov` 单测覆盖率门禁）、
  `frontend`（三端 matrix：tsc + 单测 + lint + build）、`shared`（共享包 tsc + 单测）、
  `docs-links`（脚本 sha256 + 死链）、`nginx`（生产模板渲染 + `nginx -t`）、
  `images`（四个 Dockerfile 真构建 + prod compose `config`）、`e2e`（串行 `test:cov:e2e` + 真 MinIO）、
  `security`（audit-ci）、`browser`（Playwright golden path + 独立库 `ecommerce_browser`）。
  各 job 的详细门禁内容见 [`docs/development.md`](docs/development.md) 的测试一节。
- **本地聚合检查**：`scripts/ci-local.sh`（默认跳过 `e2e` / `browser`，日常提交用）与
  `scripts/ci-local.sh --full`（9 个 job 全跑，**合并前必跑**），末尾汇总表直接贴进 PR 的「验证」。
  **SKIP ≠ 通过**：缺 docker / MinIO / Playwright 浏览器的 job 会标 SKIP 并写原因，可以照抄表格，
  但不能当验证块；脚本不用 `|| true`，任一 job 失败整体退出码为 1。
- **环境初始化**：`scripts/setup-local.sh`（幂等）——Node 24 / npm 11 检测安装、仓库根 `npm install`、
  `prisma generate`、四份 `.env`、建三库 + `pg_trgm`。compose **只建开发库 `ecommerce`**，
  另外两个要自己建（`ecommerce_browser` 缺了浏览器 e2e 会连不上库）：

  ```bash
  docker exec -i ecommerce-postgres psql -U ecommerce -d postgres -c "CREATE DATABASE ecommerce_test;"
  docker exec -i ecommerce-postgres psql -U ecommerce -d postgres -c "CREATE DATABASE ecommerce_browser;"
  docker exec -i ecommerce-postgres psql -U ecommerce -d ecommerce_browser -c "CREATE EXTENSION IF NOT EXISTS pg_trgm;"
  ```

- **docs-links 的 sha256 纪律**：`scripts/check-docs-links.py` 与 gztcode/picknote 共用同一份脚本，
  `scripts/check-docs-links.py.sha256` 钉住其内容。**改脚本必须同步改 `.sha256`**
  （`shasum -a 256 scripts/check-docs-links.py` 后写回），否则 PR 先红在 checksum 这一步。
  checksum 与死链都**不许**用 `|| true` / `continue-on-error` 绕过。
- **images / nginx 也是门禁**：`images` 会真构建四个 Dockerfile 并 `docker compose config` 校验 prod
  override 插值，`nginx` 跑生产模板渲染测试（含真 `nginx -t`）——改 Dockerfile、compose、Nginx 模板
  必须让这两个 job 绿；本机没 docker 时它们只能靠 CI 验，别在 PR 里写「已验证」。
- **dependabot 与 audit-ci**：`.github/dependabot.yml` 只开 npm 生态、每周一次、`directory: /`
  （单根 lockfile 覆盖全部工作区），commit prefix 固定 `chore(deps):` / `chore(deps-dev):`。
  `.github/audit-ci.jsonc` 只对 **high / critical** 卡门（moderate 及以下只报告），白名单按
  「GHSA 编号|依赖路径」写，每条都要注明放过理由与回来修的计划。security job 必须显式带
  `--registry=https://registry.npmjs.org`：国内镜像没有 npm audit 的批量漏洞接口，会直接报
  "Invocation of npm audit failed"。
- **例外：dependabot 自动 PR 的正文是英文**（工具模板 "Bump x from a to b"，`dependabot.yml` 只能定制
  commit 的 prefix / scope，改不了正文）。这类 PR **合并前必须人工改写正文**为简体中文，并补齐
  「文档影响」「验证」两节，否则按「文档影响缺失」处理、不可合并。

## 新渠道准入

- **任何新渠道（支付或出款）必须先通过共享契约套件**：`api/test/channel-contract/` 下的
  `runPaymentProviderContract` / `runPayoutProviderContract`。在 spec 里对新实现再调一次即可，
  `fake` / `fake-payout` / `sandbox` 就是样板；契约不过 = 不允许接入。
- 契约测试走**默认 `npm test`**（jest 的 `roots` 含 `src` 与 `test/channel-contract`），不归 e2e 配置管。
- **不要改 provider 来迁就契约**：契约要能抓出真实缺陷。确实不适用的单条用 `it.skip` 并写明原因
  （例如支付「退款金额与支付金额不一致 → 拒绝」在渠道层不适用：`refund` 不带原支付金额）。
- 异步用例在同步渠道上必须 `it.skip` 并注明「能力声明为同步，`submit` / `refund` 即终态」——
  支付用 `supportsAsyncRefund`、出款用 `supportsAsync` 开关控制，不要删用例。
- 失败注入（明确拒付 / 处理中 / 结果未知）由各渠道的 spec 提供钩子：支付 `fake` 用
  `armRefundScenario`、`sandbox` 用 mock 服务的 `setRefundScenario`；出款 `fake` 用 `armScenario`、
  `sandbox` 用 `setScenario`。

## 渠道配置与默认渠道（阶段 6）

- **渠道名单只有一处事实来源**：`api/src/common/channel/channel-config.ts` 的
  `DEV_DEFAULT_CHANNELS`（非生产默认值）与 `DEV_ONLY_CHANNELS`（仅非生产的渠道）。
  启动校验（`assert-secure-config`）、注册表、`PlatformSettingService` 都读它 —— **别在别处再抄一份**。
- **支付与出款的假网关渠道名不同**：支付是 `fake`，出款是 `fake-payout`。两个独立实现、
  两个独立开关（`FAKE_PAYMENT_ENABLED` / `FAKE_PAYOUT_ENABLED`），写成一个名字会让人以为开一个就开了两个。
- **`sandbox` 只在开发环境可见**：生产环境不要写进 `PAYMENT_ENABLED_CHANNELS` / `PAYOUT_ENABLED_CHANNELS`
  （`assertSecureConfig` 直接拒绝启动），`list()` 也不会返回它。
- **默认出款渠道解析**：单子上已有的 `payoutChannel`（重试不换渠道）→ 商家 `preferredChannel`
  → 平台默认渠道（`platform_settings` 的 `payout.platformDefaultChannel`，超管后台 `/settings`）
  → 都没有则 **fail-closed**（不回落 env、不猜）。商家配了就**不再读平台默认值**。
  `PAYOUT_PLATFORM_DEFAULT_CHANNEL` 只是 DB 没有这行时的兜底。
- ⚠️ **渠道在「审批时」锁定**（不是执行时）：`PayoutService.approve()` 解析渠道并写进
  `payouts.payoutChannel`（与状态改 `APPROVED` 同一个 `updateMany`）。
  审批之后改商家偏好或平台默认，**已审批的单一律走审批时锁定的渠道**；
  渠道已停用 / 平台未配置 → **409 且不审批**（不产出打不出钱的单）。
  执行路径（`claimForExecution`）只在**存量单**（`payoutChannel` 为 null）时才兜底解析。
- ⚠️ **手动对账是异步入队**：`POST /platform/payout-reconciliations` 只建任务行并投
  `'reconcile-run'` job，主体在 `PayoutWorker` 里跑（`executeReconciliation`）。
  **接口立刻返回「已入队」，`diffCount` 恒为 0** —— 差异数要等跑完，在任务详情里看。
  理由：总预算可达 630 秒，同步执行会被网关 60 秒超时砍掉，而后台还在跑 →
  运营以为失败、连点几次。定时对账（`'reconcile'` job）**直接执行**，不再二次入队。
- **假出款网关的剧本接口语义**：`POST /api/v1/pay/fake-payout/fail-next` 的 `times` 是
  **渠道明确拒付**（`definitive: true`，可安全重试，用完重试预算后落 `FAILED` +
  `failedBeforePayout = true`）；**结果未知**用 `unknownTimes`（`definitive: false`，
  一次就落 `FAILED`、**绝不自动重试**）。写错这一个字段会造出「重复打款」或「永远不重试」两种假数据。
- **异步契约的语义边界**：`PROCESSING` 既不是成功也不是失败；`definitive: false` 的失败
  一律只告警、不自动重试（重复打款/退款的风险优先）。退款只有渠道确认成功才落 `REFUNDED`。
- **CSV 来源的 A 类差异不自动改成 `PAID`**（设计上就是人工闸）：落 `PENDING` 人工项，
  批量确认按 `IDS`（≤200）/ `FILTER`（游标分批，每批 ≤200）逐条复核，允许部分成功。
  改这个闸之前先读 `payout-reconciliation-resolver.service.ts` 顶部注释。

## 数据库迁移

- **`prisma migrate dev` 在本仓不可用**：多个历史迁移 checksum 不符，会要求 `migrate reset`（清库）。
  一律**手写 `migration.sql`**，用 `npx prisma migrate diff` 核对，再 `npx prisma migrate deploy`。
- 已落库的迁移**不要改**（checksum 会变）；要补东西就新增迁移文件。`20261022071848_add_sku_stock_version`
  在全新库上整条跳过是**故意的**，不要「修」它。
- 已应用旧版迁移的库若报 `migration have been modified`，在 `api/` 下执行
  `npm run db:fix-legacy-checksum`；**只在真报这个错时执行**，执行前先备份。
- 改完 `schema.prisma` 要 `npx prisma generate`；开发库跑 `npm run prisma:deploy`，种子 `npm run prisma:seed`。
- 商品搜索依赖 `pg_trgm`；托管数据库（RDS/Cloud SQL）上应用用户通常无权 `CREATE EXTENSION`，部署前让 DBA 先装。
- **定时对账漏跑需要人工补**：`RedisLockService` 的语义是「抢不到锁 = 跳过本轮，不等待不重试」，
  而定时对账是 24 小时一次、窗口按「昨天」算 —— 那一轮被跳过后**那一天的对账窗口永久缺失**
  （下一轮算的是新的一天）。补救入口：平台端 `POST /api/v1/platform/payout-reconciliations`
  可指定任意 `from`/`to` 手动补跑（不查幂等，跨 31 天内）。⚠️ 单副本部署不会触发（锁为空时直接跑），
  多副本才有这个窗口。行为由 `payout-worker.spec.ts` 的「定时对账：抢不到分布式锁时的行为」钉住。

## lint 与验证纪律

- **api lint 已归零**（阶段 8c），但全量 lint 仍耗时；日常只对改动文件跑
  `npx eslint <file>`，要求零错误。CI 的 api job 跑全量 lint 作为门禁。
- **三个前端 lint 已进 CI**（阶段 9），本地提交前建议跑 `npm run lint`。
- **失败注入必须独占**：故意改坏源码验证测试时，不要同时跑任何其他测试（会互相污染，产生假回归）。
- 三个前端共用 `packages/frontend-shared`（阶段 11b 起是 **workspace 符号链接**，不再是 `file:` 依赖；
  仓库根一次 `npm install`，各端不再单独装）。
  未迁进共享包的同名文件靠「写一份 → `cp` → `diff`」保持一致：`components/ui/button.tsx` 三份逐字节相同。
  `lib/jwt-callback.ts` 三端各只有一句 `export *`（薄壳），逻辑**单源在共享包**，不要按老办法手工同步。
  但三份 `lib/api-client.ts` **结构不同，不要强行统一**，只保证语义一致。
- 前端测试断言要具体：401 要同时断言没调后端；400 要断言错误文案；白名单要 `toEqual` 完整 body，
  不能只断言「不含某字段」。`vi.mock` 的路径必须与被测文件的 import 完全一致（`@/auth`、`@/lib/api-client`）。
