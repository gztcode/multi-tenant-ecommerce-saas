# 开发指南

本地环境搭建、测试、代码规范与日常工具。生产部署见[部署指南](deployment.md)。

## 本地开发（不用 Docker）

```bash
# 1. 数据库
cd infra && docker compose up -d postgres redis

# 2. 依赖（npm workspaces：仓库根一次装完，含共享包）
npm install

# 3. 后端
cd api
cp .env.example .env
npm run prisma:deploy     # 应用迁移
npm run prisma:seed      # 造平台超管 + 示例店铺 + 示例账号（见下）
npm run start:dev

# 4. 三个前端（各开一个终端）
cd storefront     && cp .env.example .env && npm run dev   # :3001
cd merchant-admin && cp .env.example .env && npm run dev   # :3002
cd platform-admin && cp .env.example .env && npm run dev   # :3003
```

> **懒人版**：上面的 1、2 步与建库、`.env` 复制可以交给 [`scripts/setup-local.sh`](../scripts/setup-local.sh)
> （幂等，随便重跑）。它做的事：检测 Node 24 / npm 11（优先 nvm，没有 nvm 且有免密 sudo 时装官方二进制）、
> 仓库根跑一次 `npm install`（workspaces 全装）、`npx prisma generate`、缺失时从 `.env.example`
> 复制**四份** `.env`（`api/` + 三个前端）、并建 `ecommerce` / `ecommerce_test` / `ecommerce_browser`
> 三个库且各装 `pg_trgm`。
>
> ⚠️ **后两个库 compose 不会自动建**：`docker compose up` 只按 `POSTGRES_DB` 建开发库 `ecommerce`。
> `ecommerce_test` 给单测与 jest e2e、`ecommerce_browser` 给浏览器 e2e（独立库，避免测试库里的历史出款
> 快照触发账目密钥自检失败），缺了会以 P1003「database does not exist」失败。手动命令见
> [`AGENTS.md`「PR 与合并闸门」](../AGENTS.md#pr-与合并闸门)。
>
> 没有 docker 时这个脚本**不会报错**，只会打印受影响的 CI job（见下一节）。

> ⚠️ **npm workspaces**（阶段 11b）：仓库根是一份 lockfile + 一个
> node_modules（依赖提升），`@ecom/frontend-shared` 以 workspace 符号链接
> 被三端引用。跑测试/构建用 `npm test --workspace api`、
> `npm run build --workspace storefront`，或直接进各目录执行原脚本
> （二进制会沿目录树向上解析到根 node_modules/.bin）。

> Node/npm 基线：Node 24 + npm 11（见仓库根 `.nvmrc`）。运行与构建也支持 Node 22，
> 但 **api 的测试实测需要 Node ≥ 24.9**（本机实测 24.24.0 + npm 11.21.3 通过）：
> NestJS 12 全家是 ESM-only，Jest 走 `require(esm)` 依赖
> `vm.SourceTextModule.prototype.hasAsyncGraph`，Node 22 没有这个 API，24.0 ~ 24.8 同样没有。
> ⚠️ `.nvmrc` 只写了主版本 `24`，`nvm install 24` 会拿到当前最新 24.x（够用），
> 但**手工装二进制或复用旧环境时务必确认小版本 ≥ 24.9**，否则 api 单测会成片报错。
> CI 与 Docker 镜像统一 npm 11；`package.json` 的 `engines` 只做提示，不作为安装闸。

> **Prisma 7**：CLI 与 `@prisma/client` 要求 Node `^20.19 || ^22.12 || >=24`（上面的基线
> 已满足）。配置入口是 `api/prisma.config.ts`（Prisma 7 不再读 `package.json#prisma`、
> 不再自动加载 `.env`）；所有 `new PrismaClient()` 必须传驱动适配器，见
> `docs/database.md` 的「Prisma 7 的配置与客户端」。

### 本机端口

本机标准端口被其他项目占用，本项目统一用：

| 服务 | 宿主机端口 | 容器内端口 |
|------|-----------|-----------|
| PostgreSQL | **15432** | 5432 |
| Redis（计划 3） | 16380 | 6379 |
| MinIO（计划 2） | 19000 | 9000 |

### 没有 Docker 时的替代路径

不是每台开发机（也不是每个 CI 沙箱）都能跑 docker。**PostgreSQL 与 Redis 可以用发行版包替代，
但必须自己搬到同一组端口上**，否则 `.env.example` 里的连接串对不上：

- PostgreSQL 监听 **15432**（不是 5432），角色/密码 `ecommerce` / `ecommerce`（与 compose 的
  `POSTGRES_USER` 一致，且该角色要能建库、装扩展）；
- Redis 监听 **16380** 且**开 `requirepass`**，密码与 `.env.example` 的
  `REDIS_URL=redis://:ecommerceRedis163@localhost:16380` 一致——只设端口不设密码，
  api 会因为「Redis 要求认证」起不来；
- 三个库 + `pg_trgm` 用 `scripts/setup-local.sh` 一次建好（见上一节）。

> 版本口径：**仓库基线仍是 compose 的 PostgreSQL 16 / Redis 7**。本机实测用发行版
> PostgreSQL 17.12 + Redis 8.0.2 跑通了单测、jest e2e 的依赖与浏览器 e2e，但这是**偏差**，
> 不是新基线；升级基线要改 `infra/docker-compose.yml` 并重新验收，不在随手改的范围内。

**MinIO 没有替代品**，这也是 e2e 在无 docker 机器上跑不起来的根因：

- media e2e（18 条）会**真实 PUT** 到 `localhost:19000`，签名、HEAD 确认、孤儿清理全走真 S3 接口；
- MinIO 社区版已经停止维护：官方镜像先后从 Docker Hub（2026-09-11）与 quay.io（2026-09-24）
  消失，LTS 二进制下载路径 `dl.min.io` 也已整体返回 **410**；
- 现在唯一可靠的来源是 compose 里钉住的 Chainguard 重建镜像（digest 见
  `infra/docker-compose.yml` 的 `minio` 段），而它**只能通过 docker 拉取**。

所以没有 docker 时：`e2e` job 在 [`scripts/ci-local.sh`](../scripts/ci-local.sh) 里只会标 SKIP
（原因写「MinIO 不可用」），**不要**靠「跳过 media 套件」把 e2e 说成通过；`images` job
（四个 Dockerfile 真构建 + prod compose 校验）同理，只能等有 docker 的环境或 CI。

### 示例账号（seed 造的）

| 角色 | 邮箱 | 密码 | 店铺子域名 |
|------|------|------|-----------|
| 平台超管 | `admin@platform.test` | `Admin12345!` | —— |
| 商家店主 | `owner@demo.platform.test` | `Demo12345!` | `demo` |
| 消费者 | `customer@demo.platform.test` | `Demo12345!` | `demo` |

> 邮箱在 seed 写入前会统一小写化——登录路径把输入小写化后**精确匹配**查询，
> 而唯一索引是 `UNIQUE (lower(email))`，两边不一致会登不进去（阶段 3 手测踩到过）。

### 本地跑假支付网关

假网关的支付页（`/api/v1/pay/fake/:paymentId`）**只在非生产环境下存在**：
`NODE_ENV=production` 且 `FAKE_PAYMENT_ENABLED=true` 时进程**硬失败**——
假网关的支付页无需登录就能把订单付掉。

```bash
cd api && FAKE_PAYMENT_ENABLED=true \
  FAKE_PAYMENT_SECRET=local-fake-payment-secret-at-least-16-chars \
  npm run start:dev
```

### 渠道配置与沙箱

支付与出款各有**渠道注册表**，启用的渠道由环境变量决定（逗号分隔）：

```bash
# 支付：非生产默认 fake；出款：非生产默认 fake-payout（两个独立实现、两个独立开关）
PAYMENT_ENABLED_CHANNELS=fake
PAYOUT_ENABLED_CHANNELS=fake-payout

# 沙箱渠道（阶段 6）：只在非生产注册，生产环境写进启用列表会启动失败
PAYMENT_ENABLED_CHANNELS=fake,sandbox
PAYOUT_ENABLED_CHANNELS=fake-payout,sandbox

# 平台默认出款渠道的兜底值（DB 里 platform_settings 有行时以 DB 为准）
PAYOUT_PLATFORM_DEFAULT_CHANNEL=fake-payout
```

- **默认出款渠道解析**：商家配置（商家后台「收款账户」页的 `preferredChannel`）
  → 平台配置（超管后台 `/settings`，落 `platform_settings`）→ **都缺失则 fail-closed**
  （不回落、不猜）。商家配了渠道就**不再读平台默认值**，避免平台没配时连坐。
- **`sandbox` 仅开发可见**：`NODE_ENV=production` 时既不注册、也不出现在渠道列表里，
  启动校验会直接拒绝启用 devOnly 渠道（`fake` / `fake-payout` / `sandbox`）。
  名单只在 `api/src/common/channel/channel-config.ts` 一处维护。
- **新渠道准入**：任何支付/出款渠道都必须先通过
  `api/test/channel-contract/` 的共享契约（`runPaymentProviderContract` /
  `runPayoutProviderContract`）。契约不过 = 不允许接入；确实不适用的单条用
  `it.skip` 写明原因，不要放宽断言。
- 出款契约是**异步**的（`submit()` + `queryPayout()`），退款契约也是
  （`refund()` + `queryRefund()`，新增 `REFUNDING` 状态）：`PROCESSING` 既不是成功
  也不是失败，`definitive: false` 的失败**绝不自动重试**。

## 测试

```bash
cd api
npm test              # 单元测试（隔离机制 / 状态机转移表 / 抽佣纯函数 / 渠道契约等；规模以 npx jest --listTests | wc -l 为准）
npm run test:e2e      # 端到端（串行；套件数以 npx jest --config test/jest-e2e.json --listTests 为准）
npm run test:cov:e2e  # 项目真实覆盖率（带 e2e 专属门禁，见下）

# 浏览器级 e2e（Playwright，真实 Chromium 走 storefront 全链路）
npm test --workspace @ecom/browser-e2e   # 登录→加购→下单→假网关支付→PAID
```

> 🔒 **e2e 覆盖率是独立的一道棘轮**（`api/test/jest-e2e.json` 的 `coverageThreshold`，
> 2026-11-27 加，同日改口径）：statements 79 / branches 60 / functions 85 / lines 79。
> 它只作用于 e2e 配置；单测那组在 `api/package.json` 的 `jest.coverageThreshold`，
> 口径与阈值见下面的「单测覆盖率口径」。
>
> - **口径（分母只算产品文件）**：`test:cov:e2e` 的 `collectCoverageFrom` 先排除
>   `src/**/*.module.ts` / `src/main.ts` / `src/**/*.spec.ts`，再排除 11 个
>   **e2e 永远不会加载的脚本与启动引导文件**：`src/load-env.ts`、
>   `src/common/config/load-env.ts`、`assert-payout-encryption-key.ts`、
>   `swagger-config.ts`、`seed-guard.ts`、`env-import-order-scanner.ts`、
>   `src/common/db/tx-boundary-{scanner,exemptions}.ts`、
>   `src/common/guards/controller-roles-{scanner,exemptions}.ts`、
>   `src/modules/billing/ledger-check.ts`。排除前分母 225 个文件（其中 11 个恒 0%），
>   排除后 **214 个产品文件、无 0% 文件**。其中 8 个只被 `scripts/*.ts`
>   调用（两个 load-env、三个 `*-scanner`、两个 `*-exemptions` 数据表、
>   `ledger-check`），`seed-guard` 只被 `prisma/seed.ts`（子进程）调用，`swagger-config` 与
>   `assert-payout-encryption-key` 只被已排除的 `main.ts` 调用（e2e 用
>   `Test.createTestingModule(AppModule)` 启动，不走 `main.ts`）。
> - **算式**：两遍实测 `81.24 / 62.29 / 87.16 / 81.11`（两遍完全一致），
>   向下取整再减 2 个点（81-2=79、62-2=60、87-2=85、81-2=79）。
>   只许**上调**，下调阈值等同于允许覆盖率倒退。
> - **为什么必须排除 spec**：旧口径的 `src/**/*.ts` 把 79 个 `*.spec.ts`
>   （约 8830 行）也算了进去，而 e2e 永远不会加载单测文件 —— 它们恒为 0%，
>   把真实覆盖率压到 lines 36.58%，34% 的门槛证明不了产品代码有没有被测到。
>   排除后同一批 e2e 的 lines 是 81.11%。
> - **反向证明**（2026-11-27 实测）：临时挪走 `payment` / `catalog` / `settlement` /
>   `ledger-reconciliation` 四个套件 → `75.95 / 57.28 / 80.32 / 75.76`，四项全部
>   低于阈值、退出码 1；临时把阈值改成 99 → 全绿套件下仍四项不达标、退出码 1。
> - **不要和单测共用 `coverage/`**：e2e 用自己的 `coverage-e2e/`（配置里写死），
>   两边的报告互相覆盖会得出错误结论；该目录已进 `.gitignore`。
> - 49 个套件在同一个进程里累积 Istanbul 覆盖率，默认堆（本机实测约 2GB）会
>   OOM 崩掉（`FATAL ERROR: Ineffective mark-compacts near heap limit`），
>   `test:cov:e2e` 因此带 `--max-old-space-size=4096`。

> ✅ **跑 e2e 不需要停 api 容器**（阶段 5c 实测更正）。队列前缀隔离
> （`BULLMQ_PREFIX=bull-e2e`）与每轮清库早已实现，**容器 api 全程在跑**的情况下
> 阶段 6 实测 657/657、阶段 8 实测 663/663、阶段 9 实测 663/663、
> 阶段 10 实测 663/663 全绿（阶段 10 还在**连接池压到 5 条**的严苛条件下
> 连跑两次全绿 —— 即 GitHub 2 核 runner 的默认池大小）。
> 若仍遇到**随机的假失败**，再 `docker compose stop api` 排除。
> 历史背景见
> [阶段 3 验收记录 §一](requirements/archive/plans/2026-10-24-plan-03-acceptance.md)。

### 单测覆盖率口径

`npm run test:cov`（CI 的 api job 跑的就是它）带 `api/package.json` 的
`jest.coverageThreshold` 门禁：statements 58 / branches 52 / functions 52 / lines 58。

- **分母只算产品源码**：`jest.collectCoverageFrom` 为 `src/**/*.ts`，排除
  `src/**/*.spec.ts`、`src/main.ts`、`src/**/*.module.ts`。**不排除「单测没覆盖到」
  的产品文件** —— controller / DTO / worker 这类主要靠 e2e 覆盖的文件仍留在分母里，
  如实反映单测缺口（目前仍有相当一部分文件恒 0%），不要为了让数字好看把它们剔掉。
  `src/load-env.ts` 与 `src/common/config/load-env.ts` 是启动副作用模块，虽只有几行
  语句，但同属产品源码，保留。
- **旧口径为什么失真**：`**/*.(t|j)s` 以 `api/` 为根，把 `api/test/**`（含所有
  `*.spec.ts` 自身）、`prisma/seed.ts`、`scripts/*.ts` 都算进分母 —— spec 在测试运行时
  必然执行，等于用测试抬高覆盖率；脚本与 seed 单测永不加载、恒 0%，又把整体拉低。
  新旧阈值没有可比性。
- **算式**：按 CI 的 2 核 runner 等效并发（`maxWorkers=1`）跑两遍 `npm run test:cov`，
  两遍均为 `60.39 / 54.35 / 54.6 / 60.62`，向下取整再减 2 个点（60-2=58、54-2=52、
  54-2=52、60-2=58）。只许**上调**，下调阈值等同于允许覆盖率倒退。
- **分母规模**现场数，不写死：
  `find src -name '*.ts' ! -name '*.spec.ts' ! -name '*.module.ts' ! -name 'main.ts'`
  —— 纯类型文件没有可执行语句，Istanbul 不会计入。
- **反向证明**（2026-11-29 实测）：阈值临时改 99 → 套件全绿仍四项报
  `does not meet "global" threshold`、退出码 1；临时挪走
  `payout-reconciliation.service.spec.ts` → `58.19 / 52.69 / 51.88 / 58.34`，
  functions 跌破 52、退出码 1。

三个前端各自 `npx tsc --noEmit && npm run lint && npm run build`。
**三个前端都有单元测试**（Vitest；各端用例数以 `npx vitest list` 为准）：

```bash
cd merchant-admin  && npm test   # 中转路由的护栏（认证 / 白名单 / 畸形请求体 / 批量上限 / 订单白名单）+ 计费白名单 + 令牌刷新 + jwt 回调的决策逻辑 + 出款/收款账户组件测试
cd storefront     && npm test   # 中转路由与纯函数的白名单 + **前端组件测试**（jsdom + Testing Library：加购按钮 / 地址簿 / 主题轮询）+ jwt 回调的决策逻辑
cd platform-admin && npm test   # 计费与对账中转路由的白名单 + 页面级测试 + 套餐表单 / 平台默认渠道设置的组件测试
```

> ✅ **三个前端都有组件测试基建**（`vitest.config.ts` + `test/setup.ts`）：
> `storefront` 与 `platform-admin` 早就有，`merchant-admin` 在阶段 5d 之后补齐
> （`test/components/` + `test/app/`，逐文件用 `// @vitest-environment jsdom` 切换）。
> `jwt` 回调的**决策逻辑**另外抽成纯模块，阶段 7c 起收编进
> `packages/frontend-shared/src/jwt-callback.ts`（三端共用一份，各端
> `src/lib/jwt-callback.ts` 只是再导出），在 node 环境下单测。
>
> ⚠️ `vitest.config.ts` 里两处**不要删**：根级 `esbuild: { jsx: 'automatic' }`，
> 以及 `'server-only'` 的空模块 alias —— 删了组件测试或 next-auth 的 import 会直接炸。

e2e 与单元测试都跑在**测试库** `ecommerce_test` 上，与开发库物理隔离。

> CI（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)）共 **9 个 job**，逐个对应一道门禁：
>
> | job | 门禁内容 | 依赖 |
> |-----|---------|------|
> | `api` | `prisma generate` → `tsc --noEmit` → 全量 lint → `test:cov`（**单测覆盖率门禁只在 `--coverage` 时生效**，用 `npm test` 等于门禁不存在） | postgres 16 + redis 7 服务容器，另装 `pg_trgm` |
> | `frontend` | matrix（storefront / merchant-admin / platform-admin）各自 `tsc --noEmit` → 单测 → lint → `next build`（storefront 注入 `NEXT_PUBLIC_TENANT_SUBDOMAIN=demo`；三端构建都要 `AUTH_SECRET` + `AUTH_TRUST_HOST`） | 无 |
> | `shared` | `packages/frontend-shared` 的 `tsc --noEmit` + 单测：钱（money / format-price）、令牌、鉴权这些「改错了没人会红」的逻辑 | 无 |
> | `docs-links` | 先 `shasum -a 256 -c scripts/check-docs-links.py.sha256`，再 `python3 scripts/check-docs-links.py --all`（固定 Python 3.12）；checksum 不符与死链都让 PR 变红 | 无 |
> | `nginx` | `node --test infra/nginx/prod-conf.render.test.mjs`：生产模板渲染、限流占位行展开、metrics 白名单；用例里的 `nginx -t` 在 runner 上真跑 | runner 自带 docker（缺 docker 时该用例内部跳过） |
> | `images` | 四个 Dockerfile 真构建（api / storefront / merchant-admin / platform-admin，**context 都是仓库根**）+ `docker compose -f infra/docker-compose.yml -f infra/docker-compose.prod.yml config` 插值校验 | docker |
> | `e2e` | 串行 `test:cov:e2e`（e2e 覆盖率门禁，阈值是只许上调的棘轮）；测试库跑迁移后执行，media 套件真实 PUT | postgres 16 + redis + 真 MinIO 容器 |
> | `security` | 根依赖 `npm ci --workspaces=false --ignore-scripts` 后跑 `npx audit-ci --config .github/audit-ci.jsonc --registry=https://registry.npmjs.org`；只对 high / critical 卡门 | 官方 npm registry（镜像没有 audit 批量接口） |
> | `browser` | 建独立库 `ecommerce_browser`（+ `pg_trgm`）→ `npx playwright install --with-deps chromium` → `npm test --workspace @ecom/browser-e2e`：真浏览器打真前后端的 golden path | postgres + redis + Playwright 浏览器 |
>
> 本地如何逐条复刻（含缺 docker / MinIO 时怎么标 SKIP）见本文末「合并前检查」。

### 单测冷启动偶发变红：并行 worker 数超出机器承受能力（事项 #31，2026-11-27）

> 起因：PR #60 报告「同一 commit、同一 Node 24 大版本，跑三次里有一次 1 套件 /
> 2 用例变红，日志被 tail 截断没定位到」。本机冷跑复现后查明：**不是环境预热，
> 也不是套件之间互相污染**，而是 jest 按 CPU 核数自动并行，在一台 8 核 / 8GB
> （其中 OrbStack 虚拟机固定占 4GB）的机器上开 7 个 worker，把 Prisma query
> engine 和 localhost 往返拖过了测试里的固定时间预算。另一类红与本问题无关、
> 但同样表现为「随机」：**OrbStack 会在跑批中途自动关机或重启容器**，
> 让连 Redis / Postgres 的用例当场失败。两类都要认，别混成一个结论。

**复现条件**（三条同时满足时稳定变红，缺一条就可能全绿）：

1. 冷启动：跑前 `npx jest --clearCache`（`npm install` 后首次跑、CI 冷缓存都算）；
2. 测试库刚重建：`DROP SCHEMA public CASCADE` + `CREATE SCHEMA public`，再靠
   `npm test` 前置的 `test/deploy-test-db.mjs` 重新 `prisma migrate deploy`；
3. jest 用默认并行度（`maxWorkers` 未设 → 8 核机器 = 7 个 worker）。

**修复前样本**（2026-11-27，本机 8 核 / 8GB，Node 24.11.0，commit `f2d0a68`，
11 轮冷跑：**10 红 1 绿**，每轮都跑满全量单测，规模以
`npx jest --listTests | wc -l` 为准）：

| 轮次 | 结果 | 失败面 |
|------|------|--------|
| run-01 | 红 | 3 套件 / 10 用例（tenant-prisma、guest-order、sandbox-payout） |
| run-02 | 红 | 2 套件 / 2 用例（tenant-prisma、payout 契约） |
| run-03 | 红 | 1 套件 / 5 用例（tenant-prisma） |
| run-04 | 红 | 1 套件 / 4 用例（tenant-prisma） |
| run-05 | 红 | 1 套件 / 6 用例（tenant-prisma） |
| run-06 | 红 | 1 套件 / 4 用例（tenant-prisma） |
| run-07 | 红 | 1 套件 / 5 用例（tenant-prisma） |
| run-08 | 红 | 1 套件 / 2 用例（tenant-prisma） |
| run-09 | **绿** | —（同样冷跑，机器当时空闲） |
| run-10 | 红 | 2 套件 / 8 用例（tenant-prisma、guest-order） |
| run-11 | 红 | 环境中断：`P1001 Can't reach database server`（见下面「环境陷阱」） |

**失败形态**：全部是超时或连接类，**没有一条断言失败**，集中在三处真实 I/O：

- `src/common/tenant/tenant-prisma.service.spec.ts`（真实 Postgres）：
  `Exceeded timeout of 5000 ms for a test`，日志里伴随
  `Response from the Engine was empty`；
- `src/modules/order/guest-order.controller.spec.ts:43`（真实 Redis）：
  `Exceeded timeout of 5000 ms for a hook`；
- `src/common/payment/sandbox-payout.provider.spec.ts` 与
  `test/channel-contract/payout-provider.contract.spec.ts`（进程内 mock HTTP 服务）：
  `ServiceUnavailableException: 沙箱渠道调用失败（POST /payout）：TimeoutError: The operation was aborted due to timeout`。

**根因**（三层叠加，缺一层都不会红得这么稳定）：

1. **并发度只看核数、不看内存**：每个 jest worker 都要装一整套 Nest + ts-jest +
   Prisma query engine。7 个 worker 冷编译 77 个套件时，本机空闲内存最低掉到 **31 MB**、
   `load average` 峰值接近 **29**（每 10 秒采一次、共 517 个样本，其中还有别的 agent
   在同机跑），单条 `prisma.tenant.create` 从 ~100ms 涨到 5s 以上，
   engine 进程甚至会空响应。同一套代码、同一个刚迁移的空库，
   `npx jest src/common/tenant/tenant-prisma.service.spec.ts --runInBand` 只跑 **2.8 秒、25 个用例全绿**。
2. **两个固定预算原本按「空闲机器」估的**：jest 默认 `testTimeout: 5000`；沙箱出款渠道的
   `SANDBOX_HTTP_TIMEOUT_MS = 3_000`（`api/src/common/payment/sandbox-payout.provider.ts:23`）。
   机器被压满时，一次本该几十毫秒的 localhost 往返也会超过 3 秒。
3. **`tenant-prisma.service.spec.ts:29-35` 每个用例 `new TenantPrismaService()` + `$disconnect()`**，
   25 个用例 = 25 次 query engine 启停，把这条最脆的路径再放大一档。

**已排除的两个假设**：

- **`process.loadEnvFile` 在 jest 多 worker 下偶发不生效**（`api/test/setup-unit-env.ts`
  顶部注释里「复现概率约 50%」的说法）：11 轮冷跑里**一次都没出现**
  `Environment variable not found: DATABASE_URL`，日志每轮都有
  `Environment variables loaded from .env`。该注释已按实测结论改写。
- **套件之间互相污染**：失败与执行顺序无关，且单跑最可疑的那个套件全绿（见上）。

**修法（已落库：`api/package.json` 的 `jest` 字段加 `"maxWorkers": "50%"`）**：

1. 并发上限按核数的 50% 算：本机 8 核 → 4 个 worker，GitHub 标准 2 核 runner → 1 个
   （CI 会串行跑完 api 单测，慢一些但不会再被自己压垮）。这是唯一被数据支持的变量。
2. **不要**靠调大 `testTimeout` 或渠道超时来"修"：实测无效 —— 把 jest 预算放宽到 30 秒后，
   run-36 里 `src/modules/order/guest-order.controller.spec.ts` 的钩子照样超时
   （原因是被容器重启打断，见下），拉长预算只是把"5 秒红"变成"30 秒红"，
   还让真正挂住的用例多占半分钟才报错。所以 `testTimeout` 保持默认。

**并发度对照数据**（全部是"清库 + 清 jest 缓存"的冷跑；本机 8 核 / 8GB，Node 24.11.0，
commit `f2d0a68`）：

| 配置 | 轮次 | 结果 |
|------|------|------|
| 默认（`maxWorkers` = 7）+ jest 5s + 沙箱 3s | run-01~run-11（11 轮） | **10 红 1 绿** |
| `maxWorkers: "50%"`（4 个）+ jest 5s，沙箱 3s | run-12（1 轮） | 红（沙箱渠道 3s 超时） |
| `maxWorkers: "50%"`（4 个）+ jest 30s，沙箱 3s | run-13、run-14（2 轮） | 2 绿 |
| `maxWorkers: "50%"`（4 个）+ jest 30s + 沙箱 30s | run-15~run-42（28 轮） | **27 绿 1 红**（run-36：容器在跑批中途重启） |
| **还原成干净工作区**（无任何改动，默认 7 个 worker） | 收尾复跑 1 轮 | **红：1 套件 / 2 用例** —— 与 PR #60 报告的形态一致 |
| `npx jest --maxWorkers=2`，默认 5s 预算 | 隔离实验 3 轮 | **3 绿** |
| `npx jest --maxWorkers=3` / `--maxWorkers=4`，默认预算 | 各 3 轮 | 各 2 绿 1 红（两轮的红都是 OrbStack 跑批中途关机） |
| `npx jest src/common/tenant/tenant-prisma.service.spec.ts --runInBand` | 1 轮 | 绿（2.8 秒 / 25 个用例） |
| **落地配置**（`"maxWorkers": "50%"` + 默认 5s，即本仓现在的设置） | 10 轮 | **8 绿 2 红**：1 次 OrbStack 重启 postgres（PG 日志里同一分钟的 `fast shutdown`），1 次沙箱 3 秒预算在系统级负载（Spotlight 索引把 load 拉到 16）下击穿 |

**合计 43 轮完成的冷跑：30 绿 13 红**（另有 1 轮因中途人工叫停而作废）。13 红里
**11 红是并发过高**（Prisma engine 空响应 / 5 秒预算击穿 / 沙箱 3 秒预算击穿），
**2 红是 OrbStack 在跑批中途关机或重启容器**（`P1001` /
`ioredis MaxRetriesPerRequestError`）。**没有一条是断言失败。**

**关于 PR #60 报告的"1 套件 / 2 用例"那次失败**：在**还原成干净工作区的收尾复跑**里
复刻出来了 —— 默认 7 个 worker、无任何改动，红的就是
`src/common/tenant/tenant-prisma.service.spec.ts` 的 2 个用例，
报 `Exceeded timeout of 5000 ms for a test`，日志里同时出现
`Response from the Engine was empty`。也就是说这条报告不是"环境预热"，也不是另一个幽灵 bug：
它和上表里其余 10 次红是同一族（并发过高 → Prisma 引擎在 5 秒预算内没回来）。
⚠️ 仍要说清边界：**这是 8 核机器 + 多个 agent 同时在跑的本机，不是 CI 的 2 核 runner**，
所以"CI 上为什么红"只能给到"形态与机制一致、可在本机复现"，没有 CI 现场的完整日志就
无法把因果钉死在 CI 那一轮上。

**结论强度与残余风险**：

- 并行度是**关键变量**：默认 7 个 worker 下 12 轮 11 红（含还原后复跑那轮）；2 个 worker 下 3 轮全绿。
- 但它**不是**唯一变量，也不是"改了就永不红"：run-36 证明容器/VM 一重启，任何预算都会红。
  这类只能靠"跑前确认三个容器 healthy"来防（见下面环境陷阱）。
- 落地 `50%` 之后的 10 轮冷跑是 **8 绿 2 红**，两次都能落到机器级干扰上（容器被重启、
  系统索引把 load 拉到 16）。**本机不是干净基准**：同一时刻 macOS 的 Spotlight 索引
  （`mds` / `mdworker_shared`）就能吃掉一半 CPU。CI 的 2 核 runner 上 `50%` = 1 个 worker，
  不处在这个量级；若本机仍偶发，先看下面环境陷阱，别急着回退并发设置。
- 支付侧 `api/src/modules/payment/sandbox-payment.provider.ts:34` 的 3 秒超时同样硬编码、
  没有构造参数可覆盖；若哪天它开始红，改它属于产品行为变更，要单独评估，别顺手改。


**排查时踩到的环境陷阱**（与本 bug 无关，但会伪装成 flaky，别误判）：

- **OrbStack 会自动关机**：本机 Docker 跑在 OrbStack 里（`memory_mib: 4096`），
  跑批期间它**多次**（至少 4 次）在无操作的情况下自行关机或重启容器
  （`~/.orbstack/log/vmgr.log` 里是 `deadline reached - power off`），
  容器随之消失或重建 → 测试报 `P1001 Can't reach database` / `fetch failed` /
  `connect ECONNREFUSED` / `ioredis MaxRetriesPerRequestError`。这类失败
  **不是测试或代码的问题**，重跑前先 `orb start` 并确认 `docker ps` 里三个容器
  都是 `healthy`；批量跑时更要在**每一轮开跑前**确认一次（判据用
  `docker exec ecommerce-postgres pg_isready`，光看 `docker ps` 会被
  「容器还在、VM 即将关」的窗口骗过去）。
- **Node 22 跑不了 api 单测**：即使 `engines` 写的是 `>=22`，用 Node 22.21.1 跑
  `npx jest` 会在加载 `@nestjs/common`（ESM）时直接报
  `Must use import to load ES Module`，整套 0 用例。跑单测请用 Node 24
  （CI 也是 24）。
- **`npx prisma migrate deploy` 在 `api/` 下指向开发库**：它读 `DATABASE_URL`，
  而单测要的是 `DATABASE_URL_TEST` —— 正确入口是 `node test/deploy-test-db.mjs`
  （`npm test` 已内置）。手工重置测试库时用它，否则清了测试库却把迁移打到开发库上。

**下次再遇到单测随机变红，按这个顺序查**：

1. **完整日志落盘再看**，不要 `| tail`：
   `npm test -- --json --outputFile=result.json > run.log 2>&1`，
   失败的 `fullName` + 首行错误从 `result.json` 里读，别靠截断的 stdout。
2. **先分类**：断言失败 → 真 bug；`Exceeded timeout` / `TimeoutError` /
   `P1001` / `fetch failed` / `Environment variable not found` → 先怀疑环境与并发。
3. **单跑那个套件**（`npx jest <file> --runInBand`）：单跑绿、全量红 = 并发/资源问题；
   单跑也红 = 用例自身或环境问题。
4. **降并发复跑**：`npx jest --maxWorkers=2`。降下来就绿，基本可锁定并发度过高。
5. **确认依赖容器**：`docker ps` 三个容器是否 `healthy`；`orb status` 是否 `Running`。
6. 需要对照历史数据时，冷跑脚本与每轮快照的做法见本节的复现条件 ——
   关键是**每轮都清库 + 清 jest 缓存**，否则第二轮起就是热跑，测不出东西。

## 前端内容安全策略（CSP）

三个前端（storefront / merchant-admin / platform-admin）都用 `src/proxy.ts`（Next 16 的
`middleware.ts` 新名字）**每请求生成一个随机 nonce**，同时写进请求头与响应头 —— Next 从
**请求头**的 `content-security-policy` 里取 nonce，再给自己生成的内联脚本打上 `nonce` 属性。
指令拼装是纯函数，唯一事实来源在 `packages/frontend-shared/src/csp.ts`（三端 `proxy.ts` 内容相同）。

- **静态预渲染的页面拿不到 nonce**（构建期就把内联 flight 脚本烤死了），所以三端根布局声明
  了 `export const dynamic = "force-dynamic"`。新增静态页面时如果发现页面脚本被 CSP 拦掉，
  先查这条。
- **`MEDIA_ORIGINS`**：媒体来源白名单（逗号分隔的 origin），进 `img-src` 与 `connect-src`。
  商品图是原生 `<img>` 直连 `MINIO_PUBLIC_URL`，商家后台还用浏览器直接 PUT 到 MinIO 预签名 URL，
  所以这两个指令都要放行。开发模式不配时默认 `http://localhost:19000`；**生产不配则不放行任何
  外部来源**（图片会挂）。值写错（不是合法 http/https origin）会直接抛错，不做静默放行 ——
  宁可起不来，也不要以为开了白名单其实没开。
- **dev / 生产显式分支**：dev 额外放行 `'unsafe-eval'`（React 开发模式用 eval 还原服务端错误栈）
  与 `ws://localhost:*`（HMR）。**生产分支没有 `'unsafe-eval'`**；`style-src` 的
  `'unsafe-inline'` 是必需的（storefront 主题 CSS 用 `dangerouslySetInnerHTML` 注入 `<style>`，
  商家后台有内联 `style` 属性），但 `script-src` 不用 `'unsafe-inline'`。
- 没加 `upgrade-insecure-requests`：本机与 compose 的 MinIO 都是 `http://localhost:19000`，
  加上会把图片请求升级成 https 而全部失败。上 HTTPS 之后再考虑。

## 合并前检查：文档与验证

### 文档影响必填

PR 正文必须包含「文档影响」一节 —— [`.github/pull_request_template.md`](../.github/pull_request_template.md)
已内置，按模板填即可。**这一节被删掉或整节留空，PR 视为不可合并**：不是「有空再补」，
而是合并闸门。只改测试或 CI 也**必须**写一句「仅工程内部，无需文档」，空着和没写一样。

### 哪些改动必须更哪些文档

| 改动类型 | 必须更新 |
|---------|---------|
| 新增 / 修改 / 删除 API 端点 | [`architecture.md`](architecture.md) 的端点或能力清单；能力清单尚未建立时，至少在 PR 正文写清变更，并在 [`requirements/backlog.md`](requirements/backlog.md) 挂一条「能力清单补齐」，不许默认「代码即文档」 |
| 新增 / 修改环境变量 | [`deployment.md`](deployment.md) §3「密钥与配置」+ 对应 `.env.example`（`infra/`、`api/`、三个前端各自那份） |
| 新增 / 修改周期任务、队列、指标 | [`architecture.md`](architecture.md)（调度周期、队列名、指标名与含义） |
| 行为口径变更（业务规则、默认值、阈值） | [`requirements/backlog.md`](requirements/backlog.md) 记录裁决，相关运维文档（`deployment.md` / `database.md`）同步 |
| 仅改测试 / CI | 无需文档，但 PR 的「文档影响」仍要写「仅工程内部，无需文档」 |

判断标准只有一条：**读者只按现有文档操作会不会做错**。会，就必须改文档；不会，才允许写
「无需文档」，并说明理由。死链检查（[`scripts/check-docs-links.py`](../scripts/check-docs-links.py)）
只能证明链接没断，**证明不了「行为变了文档没跟」**，别拿它当文档影响已确认的证据。

### 验证

合并前在本地跑聚合检查，把末尾的汇总表贴进 PR 的「验证」一节：

```bash
scripts/ci-local.sh --full
```

[`scripts/ci-local.sh`](../scripts/ci-local.sh) 按 ci.yml 的 9 个 job 逐个复刻，两种跑法：

- **默认（不加参数）**：跳过 `e2e` 与 `browser` 两个重活，其余 7 个 job 照跑——日常提交够用；
- **`--full`**：9 个 job 全跑，**合并前跑这个**。

三条要记住的口径：

1. **SKIP ≠ 通过**。缺 docker、MinIO、Playwright 浏览器或测试库的 job 会标 SKIP，并在「说明」列
   写清缺什么、补哪里。汇总表可以照抄进 PR，但**不能把带 SKIP 的 job 当验证块**——要真验证就得
   补齐前置条件重跑，或者等 CI。
2. 脚本**不用 `|| true`** 掩盖失败：任一 job 非零退出，整体退出码就是 1，并在终端打出失败日志的尾部。
3. 两处与 CI 的已知差异（都是本机限制，不是放宽标准）：
   `security` 在**临时目录**装根依赖后扫描（CI 的 `npm ci --workspaces=false` 会清掉工作区的
   `node_modules`，本地不能这么干）；env 取自 `api/.env`（本机 Redis 带 `requirepass`，
   CI 的 service 容器没有密码）。

环境还没配好时先跑 [`scripts/setup-local.sh`](../scripts/setup-local.sh)（幂等），它会把 Node/npm、
依赖、四份 `.env`、三个库与 `pg_trgm` 一次补齐；缺 docker 的部分它只会提示，不会失败。

GitHub Actions 因额度 / 网络不可用时，**以本地汇总表为准**；CI 可用时仍以 CI 为准，
本地跑只是提前发现问题。

## 代码规范与 lint

- **api lint 已归零**（阶段 8c），但全量 lint 仍耗时；日常只对改动文件跑
  `npx eslint <file>`，要求零错误。CI 的 api job 跑全量 lint 作为门禁。
- **三个前端 lint 已进 CI**（阶段 9），本地提交前建议跑 `npm run lint`。
- 文案、注释、测试名、commit message 一律**简体中文**；commit 用中文
  conventional commits（`feat(api): ...` / `fix(front): ...`）。
- 更完整的硬性约定（租户隔离、事务边界、金额单位、迁移手写、渠道准入等）见
  仓库根 [`AGENTS.md`](../AGENTS.md)。

## 推送到 GitHub

本仓库远端是 `gztcode/multi-tenant-ecommerce-saas`。常规 `git push` 即可：

```bash
git push -u origin <分支名>
```

**若 `git push` 超时失败**（某些网络环境下 `github.com:443` 不可达，但 `api.github.com` 可达），
改用仓库里的 API 推送脚本：

```bash
export GH_TOKEN=$(gh auth token)
node tools/push-via-api.mjs <本地分支> <远端分支>
```

它通过 Git Data API 手工构造 tree / commit / ref，效果与 `git push` 等价。

中文分支名会让 `gh api` 的参数编码出错（422 / 打印字节数组），此时改用 curl 版：

```bash
export GH_TOKEN=$(gh auth token)
node tools/push-via-api-curl.mjs <本地分支> <远端分支>
```
