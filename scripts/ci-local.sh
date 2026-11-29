#!/usr/bin/env bash
#
# 本地 CI 门禁：等价复现 .github/workflows/ci.yml 的 14 项检查。
#
# 背景：2026-11-29 18:30 起本仓的 GitHub Actions 因**账户计费**不可用
# （所有 job 1–2 秒内失败、steps=0，注解为
#   The job was not started because recent account payments have failed
#   or your spending limit needs to be increased.），
# 于是需要在本机复现同一批检查，把「本地全绿」当作合并依据。
#
# 设计原则（与 ci.yml 对齐）：
#   1. 命令与 CI 一致，步骤顺序也一致 —— 不自创捷径、不换更宽松的等价物。
#   2. 环境变量与 CI 同形，但**值一律运行时推导**：从 .github/workflows/ci.yml
#      解析、或从本机容器读取。脚本里不落任何密钥字面量。
#   3. 失败即红：不用 `|| true` / `continue-on-error` 吞掉任何一步的失败；
#      脚本里没有 `||` 这类吞错写法，任何一步失败都会变成 FAIL 并留下日志。
#   4. 跑不了的检查一律 SKIP 并写明原因，**不许**算 PASS。
#
# 与 CI 的已知差异（详见 docs/development.md「本地 CI 门禁」一节）：
#   - 依赖服务：CI 用 service 容器；本机直接用 OrbStack 里已在跑的
#     postgres / redis / minio 容器（端口 15432 / 16380 / 19000），不另起容器。
#   - Redis：CI 的 service 容器没有 requirepass，本机开了 → REDIS_URL 带口令；
#     并使用独立 db 序号（默认 5），避免与本机开发队列互相清。
#   - 数据库：CI 每个 job 独占一台 runner（独占库），本机顺序执行共用一套容器
#     → 这里给 api / e2e 各开一个独立库（ecommerce_ci_api / ecommerce_ci_e2e），
#     浏览器 e2e 用仓库里写死的 ecommerce_browser（playwright 配置单源）。
#   - Node：CI 用 node 24 / node 22 的最新补丁；本机用 asdf 里的 24.11.0 / 22.21.1。
#   - npm：CI 显式 `npm install -g npm@11`；本机两个 Node 自带的 npm 已是 11.x。
#   - python：CI 固定 3.12；本机用系统 python3（3.10）。
#   - 并发度：CI runner 是 2 核（jest 的 maxWorkers=50% → 1 个 worker；vitest / playwright
#     默认按核数 → 2 / 1）。本机核数多，按默认并行度会开 4–8 个 worker，把真实 I/O 拖过
#     用例里的固定时间预算，变出一堆 `Test timed out in 5000ms` 的假红（事项 #31）
#     → 这里显式压到与 runner 同一口径（CI_LOCAL_{JEST,VITEST,PLAYWRIGHT}_* 可覆盖）。
#   - playwright：CI 装 `chromium --with-deps`；macOS 没有 --with-deps，只装本体。
#
# 用法：
#   scripts/ci-local.sh                  # 静态档（api / frontend×3 / shared / docs-links / nginx / security）
#   scripts/ci-local.sh --full           # 追加 e2e / browser / images×4
#   scripts/ci-local.sh --job api        # 只跑某一项（可重复；也支持 frontend / images 这种族名）
#   scripts/ci-local.sh --list           # 列出全部检查项
#   scripts/ci-local.sh --keep           # 保留本地产物与日志（默认结束即清理）
#   scripts/ci-local.sh --keep-logs      # 只保留日志
#
# 退出码：0 = 全 PASS；1 = 有 FAIL；2 = 用法错误；3 = 无 FAIL 但有 SKIP（这轮不算全绿）。

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT" || exit 2

LOG_DIR="$REPO_ROOT/ci-local-logs"
CI_YML="$REPO_ROOT/.github/workflows/ci.yml"

# ── 本机差异的可覆盖入口 ───────────────────────────────────────────────
NODE24_DIR="${CI_LOCAL_NODE24_DIR:-$HOME/.asdf/installs/nodejs/24.11.0/bin}"
NODE22_DIR="${CI_LOCAL_NODE22_DIR:-$HOME/.asdf/installs/nodejs/22.21.1/bin}"
PG_CONTAINER="${CI_LOCAL_PG_CONTAINER:-ecommerce-postgres}"
REDIS_CONTAINER="${CI_LOCAL_REDIS_CONTAINER:-ecommerce-redis}"
PG_PORT="${CI_LOCAL_PG_PORT:-15432}"
REDIS_PORT="${CI_LOCAL_REDIS_PORT:-16380}"
API_DB="${CI_LOCAL_API_DB:-ecommerce_ci_api}"
E2E_DB="${CI_LOCAL_E2E_DB:-ecommerce_ci_e2e}"
BROWSER_DB="${CI_LOCAL_BROWSER_DB:-ecommerce_browser}"
REDIS_DB_INDEX="${CI_LOCAL_REDIS_DB:-5}"
BROWSER_REDIS_DB_INDEX="${CI_LOCAL_BROWSER_REDIS_DB:-6}"

# 并发度按 CI runner（GitHub 标准 2 核）对齐，不是「自创捷径」而是同一口径：
#   · jest：api 的 jest.config 是 maxWorkers="50%"，2 核 runner → **1 个 worker**；
#   · vitest / playwright 默认按核数开线程，2 核 runner → 2 / 1；
# 本机核数多，按默认并行度会在 8 核机器上开 4–8 个 worker —— 每个 worker 都要装一整套
# Nest + ts-jest + Prisma query engine，把真实 I/O 拖过用例里的固定时间预算，
# 变出一堆 `Test timed out in 5000ms` 的假红（事项 #31，见 docs/development.md）。
JEST_MAX_WORKERS="${CI_LOCAL_JEST_MAX_WORKERS:-1}"
VITEST_MAX_WORKERS="${CI_LOCAL_VITEST_MAX_WORKERS:-2}"
PLAYWRIGHT_WORKERS="${CI_LOCAL_PLAYWRIGHT_WORKERS:-1}"

# 浏览器 e2e 还要占掉 api(3100) / storefront(3001) / merchant-admin(3002) 三个端口
BROWSER_PORTS=(3100 3001 3002)

ALL_CHECKS=(
  api
  frontend:storefront
  frontend:merchant-admin
  frontend:platform-admin
  shared
  docs-links
  nginx
  security
  e2e
  browser
  images:api
  images:storefront
  images:merchant-admin
  images:platform-admin
)

# 默认（静态）档：不需要长跑依赖的那一批
STATIC_CHECKS=(
  api
  frontend:storefront
  frontend:merchant-admin
  frontend:platform-admin
  shared
  docs-links
  nginx
  security
)

# 需要清理的产物目录（相对各工作区根目录）
WORKSPACE_DIRS=(
  "$REPO_ROOT"
  "$REPO_ROOT/api"
  "$REPO_ROOT/storefront"
  "$REPO_ROOT/merchant-admin"
  "$REPO_ROOT/platform-admin"
  "$REPO_ROOT/packages/frontend-shared"
  "$REPO_ROOT/e2e-browser"
)

ARTIFACT_NAMES=(node_modules .next dist coverage test-results playwright-report)

# ── 输出小工具 ─────────────────────────────────────────────────────────
info() { printf '%s\n' "$*"; }
step() { printf '  · %s\n' "$*"; }
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}
skip() {
  printf 'SKIP: %s\n' "$*"
  exit 42
}

usage() {
  sed -n '3,40p' "$0" | sed 's/^# \{0,1\}//'
}

# ── 参数解析 ───────────────────────────────────────────────────────────
FULL=0
KEEP_ARTIFACTS=0
KEEP_LOGS=0
LIST_ONLY=0
declare -a JOB_FILTERS=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --full)
      FULL=1
      shift
      ;;
    --job)
      if [ "$#" -lt 2 ]; then
        info "错误：--job 后面需要检查项名称"
        exit 2
      fi
      JOB_FILTERS+=("$2")
      shift 2
      ;;
    --job=*)
      JOB_FILTERS+=("${1#--job=}")
      shift
      ;;
    --list)
      LIST_ONLY=1
      shift
      ;;
    --keep)
      KEEP_ARTIFACTS=1
      KEEP_LOGS=1
      shift
      ;;
    --keep-logs)
      KEEP_LOGS=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      info "未知参数：$1"
      usage
      exit 2
      ;;
  esac
done

# ── 检查项说明 ─────────────────────────────────────────────────────────
check_description() {
  case "$1" in
    api) echo "后端：类型检查 + lint + 单测（含覆盖率门禁）" ;;
    frontend:storefront) echo "店铺前台：类型检查 + 单测 + lint + 构建" ;;
    frontend:merchant-admin) echo "商家后台：类型检查 + 单测 + lint + 构建" ;;
    frontend:platform-admin) echo "平台后台：类型检查 + 单测 + lint + 构建" ;;
    shared) echo "共享前端包：类型检查 + 单测" ;;
    docs-links) echo "文档链接：脚本 sha256 校验 + 死链扫描" ;;
    nginx) echo "生产 nginx 模板渲染测试" ;;
    security) echo "依赖漏洞扫描（audit-ci，只卡 high / critical）" ;;
    e2e) echo "后端 e2e（含覆盖率门禁）" ;;
    browser) echo "浏览器 e2e（Playwright）" ;;
    images:api) echo "api 镜像构建 + 生产 compose 解析" ;;
    images:storefront) echo "storefront 镜像构建" ;;
    images:merchant-admin) echo "merchant-admin 镜像构建" ;;
    images:platform-admin) echo "platform-admin 镜像构建" ;;
    *) echo "" ;;
  esac
}

if [ "$LIST_ONLY" -eq 1 ]; then
  info "可用检查项（--job <名称>，可重复；frontend / images 为族名）："
  for id in "${ALL_CHECKS[@]}"; do
    printf '  %-26s %s\n' "$id" "$(check_description "$id")"
  done
  exit 0
fi

# ── 选择要跑的检查项 ───────────────────────────────────────────────────
SELECTED=()

if [ "${#JOB_FILTERS[@]}" -gt 0 ]; then
  for wanted in "${JOB_FILTERS[@]}"; do
    matched=0
    for id in "${ALL_CHECKS[@]}"; do
      family="${id%%:*}"
      if [ "$wanted" = "$id" ] || [ "$wanted" = "$family" ]; then
        already=0
        for picked in ${SELECTED[@]+"${SELECTED[@]}"}; do
          if [ "$picked" = "$id" ]; then
            already=1
            break
          fi
        done
        if [ "$already" -eq 0 ]; then
          SELECTED+=("$id")
        fi
        matched=1
      fi
    done
    if [ "$matched" -eq 0 ]; then
      info "错误：未知的检查项 '$wanted'（用 --list 看全部）"
      exit 2
    fi
  done
else
  if [ "$FULL" -eq 1 ]; then
    SELECTED=("${ALL_CHECKS[@]}")
  else
    SELECTED=("${STATIC_CHECKS[@]}")
  fi
fi

# ── 从 ci.yml 解析环境变量（值不落盘，运行时取） ───────────────────────
ci_job_env() {
  # ci_job_env <job> <KEY>：取 ci.yml 里该 job 的 env 变量原值
  python3 - "$CI_YML" "$1" "$2" <<'PY'
import sys

try:
    import yaml
except ImportError:
    sys.stderr.write("缺少 PyYAML，无法从 ci.yml 解析环境变量\n")
    sys.exit(2)

path, job, key = sys.argv[1], sys.argv[2], sys.argv[3]
with open(path, encoding="utf-8") as fh:
    data = yaml.safe_load(fh)
env = ((data or {}).get("jobs") or {}).get(job, {}).get("env") or {}
if key not in env:
    sys.stderr.write("ci.yml 的 job '%s' 没有 env 变量 '%s'\n" % (job, key))
    sys.exit(2)
value = env[key]
if value is None:
    value = ""
sys.stdout.write(str(value))
PY
}

ci_auth_secret() {
  # 前端构建用的 AUTH_SECRET：取 ci.yml 里 secrets.CI_AUTH_SECRET 的兜底字面量
  python3 - "$CI_YML" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
match = re.search(r"AUTH_SECRET:[^\n]*?\|\|\s*'([^']+)'", text)
if not match:
    sys.stderr.write("ci.yml 里找不到 AUTH_SECRET 的兜底字面量\n")
    sys.exit(2)
sys.stdout.write(match.group(1))
PY
}

ci_frontend_subdomain() {
  # ci_frontend_subdomain <project>：取 frontend matrix 里的 tenant_subdomain
  python3 - "$CI_YML" "$1" <<'PY'
import sys

import yaml

data = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
items = data["jobs"]["frontend"]["strategy"]["matrix"]["include"]
for item in items:
    if item["project"] == sys.argv[2]:
        sys.stdout.write(item.get("tenant_subdomain") or "")
        break
PY
}

# ── 本机凭据 / 依赖探测 ────────────────────────────────────────────────
require_docker() {
  if ! docker info >/dev/null 2>&1; then
    skip "docker 不可用（docker info 失败），无法执行依赖 docker 的检查"
  fi
}

require_pg_container() {
  require_docker
  if [ -z "$(docker ps --filter "name=^${PG_CONTAINER}$" -q)" ]; then
    skip "postgres 容器 ${PG_CONTAINER} 没在跑（先 cd infra && docker compose up -d --wait postgres redis minio）"
  fi
}

require_redis_container() {
  require_docker
  if [ -z "$(docker ps --filter "name=^${REDIS_CONTAINER}$" -q)" ]; then
    skip "redis 容器 ${REDIS_CONTAINER} 没在跑（先 cd infra && docker compose up -d --wait postgres redis minio）"
  fi
}


read_redis_pass() {
  # 本机 redis 开了 requirepass，口令从容器环境变量读，兜底解析 compose 默认值
  local key value
  # 用 awk 过滤而不用 grep：grep 无匹配时退出码 1，配合 pipefail 会中断整个检查
  key="$(docker exec "$REDIS_CONTAINER" printenv 2>/dev/null | sed -n 's/^\(REDIS_[A-Za-z_]*\)=.*/\1/p' | awk 'tolower($0) ~ /pass|pwd|auth/' | head -n 1)"
  if [ -n "$key" ]; then
    value="$(docker exec "$REDIS_CONTAINER" printenv "$key" 2>/dev/null)"
    if [ -n "$value" ]; then
      printf '%s' "$value"
      return 0
    fi
  fi
  sed -n 's/^ *REDIS_[A-Za-z_]*: *\${REDIS_[A-Za-z_]*:-\([^}]*\)}.*/\1/p' infra/docker-compose.yml | head -n 1
}

postgres_user() {
  local value
  value="$(docker exec "$PG_CONTAINER" printenv POSTGRES_USER 2>/dev/null)"
  if [ -z "$value" ]; then
    value="ecommerce"
  fi
  printf '%s' "$value"
}

local_redis_url() {
  # local_redis_url [db 序号]：CI 的 REDIS_URL 没有口令（service 容器没开 requirepass），
  # 本机有 → 必须带口令；db 序号给 e2e / browser 各留一个，避免并行会话互相清库
  local db_index="${1:-$REDIS_DB_INDEX}" pw
  pw="$(read_redis_pass)"
  if [ -z "$pw" ]; then
    printf 'redis://localhost:%s/%s' "$REDIS_PORT" "$db_index"
  else
    printf 'redis://:%s@localhost:%s/%s' "$pw" "$REDIS_PORT" "$db_index"
  fi
}

replace_db_name() {
  # replace_db_name <url> <新库名>：把 URL 里的库名换掉，其余部分原样保留
  printf '%s' "$1" | sed -E "s#^(.*://[^/]+/)[^/?]+#\1$2#"
}

ensure_database() {
  # ensure_database <库名>：不存在就建，并装上迁移与商品搜索需要的 pg_trgm
  local db="$1" user exists
  user="$(postgres_user)"
  exists="$(docker exec "$PG_CONTAINER" psql -U "$user" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'")"
  if [ "$exists" != "1" ]; then
    step "创建数据库 $db"
    docker exec "$PG_CONTAINER" psql -U "$user" -d postgres -c "CREATE DATABASE $db"
  fi
  step "安装扩展 pg_trgm（${db}）"
  docker exec "$PG_CONTAINER" psql -U "$user" -d "$db" -c 'CREATE EXTENSION IF NOT EXISTS pg_trgm;'
}

use_node() {
  # use_node 24|22：切到指定大版本的 Node（asdf 的版本要靠改 PATH，ASDF_NODE_VERSION 对 asdf 无效）
  local major="$1" dir actual
  if [ "$major" = "24" ]; then
    dir="$NODE24_DIR"
  else
    dir="$NODE22_DIR"
  fi
  if [ ! -x "$dir/node" ]; then
    skip "本机找不到 Node ${major}（期望 $dir/node），可用 CI_LOCAL_NODE${major}_DIR 指定"
  fi
  export PATH="$dir:$PATH"
  actual="$(node --version)"
  case "$actual" in
    v"$major".*) ;;
    *) skip "PATH 里的 node 是 ${actual}，与需要的 Node ${major} 不符" ;;
  esac
  step "node $actual / npm $(npm --version)"
}

# ── 各 job 的实现（步骤与 ci.yml 一一对应） ────────────────────────────
check_api() {
  use_node 24
  require_pg_container
  require_redis_container

  local db="$API_DB"
  ensure_database "$db"

  local database_url database_url_test redis_url jwt_secret payout_key
  database_url="$(ci_job_env api DATABASE_URL)"
  database_url_test="$(ci_job_env api DATABASE_URL_TEST)"
  redis_url="$(local_redis_url)"
  jwt_secret="$(ci_job_env api JWT_SECRET)"
  payout_key="$(ci_job_env api PAYOUT_ACCOUNT_ENCRYPTION_KEY)"
  export DATABASE_URL="$(replace_db_name "$database_url" "$db")"
  export DATABASE_URL_TEST="$(replace_db_name "$database_url_test" "$db")"
  export REDIS_URL="$redis_url"
  export JWT_SECRET="$jwt_secret"
  export PAYOUT_ACCOUNT_ENCRYPTION_KEY="$payout_key"

  step "npm ci --workspace api"
  npm ci --workspace api
  step "npx prisma generate"
  (cd api && npx prisma generate)
  step "npx tsc --noEmit"
  (cd api && npx tsc --noEmit)
  step "npm run lint"
  (cd api && npm run lint)
  step "npm run test:cov -- --maxWorkers=${JEST_MAX_WORKERS}（与 CI 2 核 runner 等效并发）"
  (cd api && npm run test:cov -- --maxWorkers="$JEST_MAX_WORKERS")
}

check_frontend() {
  # check_frontend <project>
  local project="$1"
  use_node 22

  local subdomain auth_secret
  subdomain="$(ci_frontend_subdomain "$project")"
  auth_secret="$(ci_auth_secret)"
  if [ -z "$auth_secret" ]; then
    fail "ci.yml 里读不到 AUTH_SECRET 的兜底值"
  fi

  step "npm ci --workspace $project"
  npm ci --workspace "$project"
  step "npx tsc --noEmit"
  (cd "$project" && npx tsc --noEmit)
  step "npm test -- --maxWorkers=${VITEST_MAX_WORKERS}（与 CI 2 核 runner 等效并发）"
  (cd "$project" && npm test -- --maxWorkers="$VITEST_MAX_WORKERS")
  step "npm run lint"
  (cd "$project" && npm run lint)
  step "npm run build"
  (cd "$project" && NEXT_PUBLIC_TENANT_SUBDOMAIN="$subdomain" AUTH_SECRET="$auth_secret" AUTH_TRUST_HOST=true npm run build)
}

check_shared() {
  use_node 22
  step "npm ci --workspace @ecom/frontend-shared"
  npm ci --workspace @ecom/frontend-shared
  step "npx tsc --noEmit"
  (cd packages/frontend-shared && npx tsc --noEmit)
  step "npm test -- --maxWorkers=${VITEST_MAX_WORKERS}（与 CI 2 核 runner 等效并发）"
  (cd packages/frontend-shared && npm test -- --maxWorkers="$VITEST_MAX_WORKERS")
}

check_docs_links() {
  if ! command -v python3 >/dev/null 2>&1; then
    skip "本机没有 python3（CI 用 3.12）"
  fi
  step "python3 --version: $(python3 --version 2>&1)"
  step "shasum -a 256 -c scripts/check-docs-links.py.sha256"
  shasum -a 256 -c scripts/check-docs-links.py.sha256
  step "python3 scripts/check-docs-links.py --all"
  python3 scripts/check-docs-links.py --all
}

check_nginx() {
  use_node 22
  step "node --test infra/nginx/prod-conf.render.test.mjs"
  node --test infra/nginx/prod-conf.render.test.mjs
}

check_security() {
  use_node 22
  step "npm ci --workspaces=false --ignore-scripts"
  npm ci --workspaces=false --ignore-scripts
  step "npx audit-ci --config .github/audit-ci.jsonc --registry=https://registry.npmjs.org"
  npx audit-ci --config .github/audit-ci.jsonc --registry=https://registry.npmjs.org
}

check_e2e() {
  use_node 24
  require_pg_container
  require_redis_container

  local db="$E2E_DB"
  ensure_database "$db"

  local database_url database_url_test redis_url bullmq_prefix jwt_secret payout_key
  database_url="$(ci_job_env e2e DATABASE_URL)"
  database_url_test="$(ci_job_env e2e DATABASE_URL_TEST)"
  redis_url="$(local_redis_url)"
  bullmq_prefix="$(ci_job_env e2e BULLMQ_PREFIX)"
  jwt_secret="$(ci_job_env e2e JWT_SECRET)"
  payout_key="$(ci_job_env e2e PAYOUT_ACCOUNT_ENCRYPTION_KEY)"
  export DATABASE_URL="$(replace_db_name "$database_url" "$db")"
  export DATABASE_URL_TEST="$(replace_db_name "$database_url_test" "$db")"
  export REDIS_URL="$redis_url"
  export BULLMQ_PREFIX="$bullmq_prefix"
  export JWT_SECRET="$jwt_secret"
  export PAYOUT_ACCOUNT_ENCRYPTION_KEY="$payout_key"

  step "npm ci --workspace api"
  npm ci --workspace api
  step "npx prisma generate"
  (cd api && npx prisma generate)
  step "npx prisma migrate deploy"
  (cd api && npx prisma migrate deploy)
  step "npm run test:cov:e2e"
  (cd api && npm run test:cov:e2e)
}

check_browser() {
  use_node 22
  require_pg_container
  require_redis_container

  # playwright 配置里把库名写死了，这里做一次一致性核对，避免连错库还绿着
  if ! grep -q "$BROWSER_DB" e2e-browser/support/env.ts; then
    fail "e2e-browser/support/env.ts 里没有 ${BROWSER_DB}，请同步 CI_LOCAL_BROWSER_DB"
  fi
  ensure_database "$BROWSER_DB"

  local port
  for port in "${BROWSER_PORTS[@]}"; do
    # lsof 没匹配到监听时退出码是 1，配合 pipefail 会让赋值失败并触发 ERR；
    # 这里必须用 if 条件判断（条件位置不触发 errexit），不要写成管道赋值。
    if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
      skip "端口 $port 已被占用，浏览器 e2e 需要独占 api/storefront/merchant-admin 三个端口"
    fi
  done

  # 本机 redis 开了 requirepass，而 playwright 的 api webServer 会继承这里的进程环境
  # （playwright.config.ts 里 `REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:16380'`），
  # 不导出就会连到无口令的 URL 报 NOAUTH。CI 的 service redis 没有口令，故 CI 无需此步。
  export REDIS_URL="$(local_redis_url "$BROWSER_REDIS_DB_INDEX")"

  step "npm ci"
  npm ci
  step "npm run prisma:generate --workspace api"
  npm run prisma:generate --workspace api
  step "npx playwright install chromium"
  npx playwright install chromium
  step "npm test --workspace @ecom/browser-e2e -- --workers=$PLAYWRIGHT_WORKERS"
  # CI=true 让 playwright 与 CI 一致：不复用本机已在跑的服务、失败重试一次
  CI=true npm test --workspace @ecom/browser-e2e -- --workers="$PLAYWRIGHT_WORKERS"
}

resolve_build_proxy() {
  # 构建阶段（apk / npm ci）在容器里跑，需要容器自己能出网。
  # CI runner 上容器直连外网；本机 OrbStack 的容器 DNS 经常不可用（本机代理吃掉解析），
  # apk 会报 "DNS: transient error" 直接失败。此时用 CI_LOCAL_BUILD_PROXY 显式指定
  # 一个容器可达的 HTTP 代理（宿主 IP:端口），通过 --build-arg 传进构建。
  local probe_image="node:22-alpine" proxy="${CI_LOCAL_BUILD_PROXY:-}"
  if docker run --rm "$probe_image" getent hosts dl-cdn.alpinelinux.org >/dev/null 2>&1; then
    printf ''
    return 0
  fi
  if [ -z "$proxy" ]; then
    # 这里在命令替换里跑（proxy="$(resolve_build_proxy)"），stdout 会被命令替换吞掉，
    # 所以 SKIP 原因必须写 stderr，退出码 42 与 skip() 一致。
    printf 'SKIP: %s\n' "容器内 DNS 不可用（本机 OrbStack 无法出网），镜像构建做不了；设置 CI_LOCAL_BUILD_PROXY=http://<宿主IP>:<端口> 指向容器可达的 HTTP 代理后重试" >&2
    return 42
  fi
  printf '%s' "$proxy"
}

check_images() {
  # check_images <name> <dockerfile>
  local name="$1" dockerfile="$2" proxy
  require_docker
  proxy="$(resolve_build_proxy)"
  if [ -n "$proxy" ]; then
    printf '· 容器内 DNS 不可用，构建走本机 HTTP 代理 %s（CI 上容器直连外网，属本机差异）\n' "$proxy"
    step "docker build -f $dockerfile -t ci-$name:local .（经代理 ${proxy}）"
    docker build --progress=plain \
      --build-arg "HTTP_PROXY=$proxy" --build-arg "HTTPS_PROXY=$proxy" \
      --build-arg "http_proxy=$proxy" --build-arg "https_proxy=$proxy" \
      -f "$dockerfile" -t "ci-$name:local" .
  else
    step "docker build -f $dockerfile -t ci-$name:local ."
    docker build --progress=plain -f "$dockerfile" -t "ci-$name:local" .
  fi
  if [ "$name" = "api" ]; then
    step "docker compose -f infra/docker-compose.yml -f infra/docker-compose.prod.yml config"
    BASE_DOMAIN=ci-placeholder.example.com docker compose -f infra/docker-compose.yml -f infra/docker-compose.prod.yml config >/dev/null
  fi
}

# ── 单个检查项的执行入口 ───────────────────────────────────────────────
run_check() {
  set -Eeuo pipefail
  # 退出码 42 = SKIP（跑不了），不是失败，别打 FAIL 行，免得日志与汇总表自相矛盾
  trap 'rc=$?; if [ "$rc" -ne 42 ]; then printf "FAIL: 命令失败（第 %s 行）：%s\n" "$LINENO" "$BASH_COMMAND" >&2; fi' ERR
  case "$1" in
    api) check_api ;;
    frontend:storefront) check_frontend storefront ;;
    frontend:merchant-admin) check_frontend merchant-admin ;;
    frontend:platform-admin) check_frontend platform-admin ;;
    shared) check_shared ;;
    docs-links) check_docs_links ;;
    nginx) check_nginx ;;
    security) check_security ;;
    e2e) check_e2e ;;
    browser) check_browser ;;
    images:api) check_images api api/Dockerfile ;;
    images:storefront) check_images storefront storefront/Dockerfile ;;
    images:merchant-admin) check_images merchant-admin merchant-admin/Dockerfile ;;
    images:platform-admin) check_images platform-admin platform-admin/Dockerfile ;;
    *) fail "未知的检查项：$1" ;;
  esac
}

# ── 磁盘卫生 ───────────────────────────────────────────────────────────
declare -a ARTIFACTS_BEFORE=()

# 被 Ctrl-C 或 kill 打断时也要清产物：磁盘卫生不能因为「跑一半被杀」就作废。
on_interrupt() {
  trap - INT TERM
  info ""
  info "收到中断信号，先清理本轮产物再退出"
  cleanup_artifacts
  exit 130
}

snapshot_artifacts() {
  local dir name path
  for dir in "${WORKSPACE_DIRS[@]}"; do
    for name in "${ARTIFACT_NAMES[@]}"; do
      path="$dir/$name"
      if [ -e "$path" ]; then
        ARTIFACTS_BEFORE+=("$path")
      fi
    done
    for path in "$dir"/coverage*; do
      if [ -e "$path" ]; then
        ARTIFACTS_BEFORE+=("$path")
      fi
    done
  done
}

existed_before() {
  local target="$1" known
  for known in ${ARTIFACTS_BEFORE[@]+"${ARTIFACTS_BEFORE[@]}"}; do
    if [ "$known" = "$target" ]; then
      return 0
    fi
  done
  return 1
}

cleanup_artifacts() {
  local dir name path removed=0
  for dir in "${WORKSPACE_DIRS[@]}"; do
    for name in "${ARTIFACT_NAMES[@]}"; do
      path="$dir/$name"
      if [ ! -e "$path" ]; then
        continue
      fi
      if [ "$name" = "node_modules" ] && existed_before "$path"; then
        step "保留 ${path}（运行前就存在，是仓库日常开发依赖）"
        continue
      fi
      rm -rf "$path"
      removed=$((removed + 1))
    done
    for path in "$dir"/coverage*; do
      if [ ! -e "$path" ]; then
        continue
      fi
      rm -rf "$path"
      removed=$((removed + 1))
    done
  done
  # 本轮构建出来的镜像（每个几百 MB ~ 1 GB），不留垃圾
  local name
  for name in api storefront merchant-admin platform-admin; do
    if docker image inspect "ci-$name:local" >/dev/null 2>&1; then
      docker rmi "ci-$name:local" >/dev/null 2>&1
      removed=$((removed + 1))
    fi
  done
  info "已清理 $removed 处产物（node_modules / .next / dist / coverage* / test-results / playwright-report / 构建镜像）"
}

# ── 主流程 ─────────────────────────────────────────────────────────────
trap on_interrupt INT TERM

snapshot_artifacts
rm -rf "$LOG_DIR"
mkdir -p "$LOG_DIR"

declare -a RESULT_IDS=()
declare -a RESULT_STATES=()
declare -a RESULT_DURATIONS=()
declare -a RESULT_NOTES=()

TOTAL=${#SELECTED[@]}
INDEX=0

for id in "${SELECTED[@]}"; do
  INDEX=$((INDEX + 1))
  log_file="$LOG_DIR/${id//:/_}.log"
  start=$(date +%s)
  printf '[%2d/%2d] %-26s ' "$INDEX" "$TOTAL" "$id"
  (run_check "$id") >"$log_file" 2>&1
  rc=$?
  end=$(date +%s)
  duration=$((end - start))

  case "$rc" in
    0)
      state="PASS"
      note="-"
      ;;
    42)
      state="SKIP"
      note="$(grep '^SKIP: ' "$log_file" | tail -n 1 | sed 's/^SKIP: //')"
      if [ -z "$note" ]; then
        note="（日志里没有写明原因）"
      fi
      ;;
    *)
      state="FAIL"
      note="$(grep '^FAIL: ' "$log_file" | tail -n 1 | sed 's/^FAIL: //')"
      if [ -z "$note" ]; then
        note="退出码 $rc"
      fi
      ;;
  esac

  RESULT_IDS+=("$id")
  RESULT_STATES+=("$state")
  RESULT_DURATIONS+=("$duration")
  RESULT_NOTES+=("$note")

  case "$state" in
    PASS) printf '✅ PASS  (%dm%02ds)\n' "$((duration / 60))" "$((duration % 60))" ;;
    SKIP) printf '⏭️  SKIP  (%dm%02ds)  %s\n' "$((duration / 60))" "$((duration % 60))" "$note" ;;
    FAIL) printf '❌ FAIL  (%dm%02ds)  %s\n' "$((duration / 60))" "$((duration % 60))" "$note" ;;
  esac

  if [ "$state" = "FAIL" ]; then
    info ""
    info "──── ${id} 日志末尾 30 行（完整日志：${log_file}）────"
    tail -n 30 "$log_file"
    info "──── $id 日志结束 ────"
    info ""
  fi
done

# ── 汇总表 ─────────────────────────────────────────────────────────────
PASS_COUNT=0
SKIP_COUNT=0
FAIL_COUNT=0
for state in "${RESULT_STATES[@]}"; do
  case "$state" in
    PASS) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    SKIP) SKIP_COUNT=$((SKIP_COUNT + 1)) ;;
    FAIL) FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
  esac
done

info ""
info "### 本地 CI 结果（scripts/ci-local.sh）"
info ""
info "| # | 检查 | 说明 | 结果 | 耗时 |"
info "|---|------|------|------|------|"
INDEX=0
for id in "${RESULT_IDS[@]}"; do
  INDEX=$((INDEX + 1))
  state="${RESULT_STATES[$((INDEX - 1))]}"
  duration="${RESULT_DURATIONS[$((INDEX - 1))]}"
  note="${RESULT_NOTES[$((INDEX - 1))]}"
  desc="$(check_description "$id")"
  # SKIP / FAIL 的原因也带进表格，贴到 PR 里能直接看出为什么没跑或为什么红
  if [ "$state" != "PASS" ] && [ -n "$note" ] && [ "$note" != "-" ]; then
    desc="${desc}（$(printf '%s' "$note" | sed 's/|/\\|/g')）"
  fi
  case "$state" in
    PASS) mark="✅ PASS" ;;
    SKIP) mark="⏭️ SKIP" ;;
    FAIL) mark="❌ FAIL" ;;
  esac
  info "| $INDEX | \`$id\` | $desc | $mark | $((duration / 60))m$((duration % 60))s |"
done
info ""
info "PASS ${PASS_COUNT} / SKIP ${SKIP_COUNT} / FAIL ${FAIL_COUNT}（共 ${TOTAL} 项）"

if [ "$FAIL_COUNT" -gt 0 ]; then
  info ""
  info "失败详情见 ci-local-logs/（--keep-logs 可保留，默认结束即清理）"
fi

# ── 清理 ───────────────────────────────────────────────────────────────
if [ "$KEEP_ARTIFACTS" -eq 1 ]; then
  info ""
  info "--keep：保留本地产物与日志"
else
  info ""
  info "清理本地产物（node_modules / .next / dist / coverage* / test-results / playwright-report）"
  info "提示：node_modules 被清掉了，继续本地开发请在仓库根跑一次 npm install"
  cleanup_artifacts
fi

if [ "$KEEP_LOGS" -eq 0 ]; then
  rm -rf "$LOG_DIR"
  info "已清理日志目录 ci-local-logs/（--keep-logs 可保留）"
else
  info "日志保留在 ci-local-logs/"
fi

if [ "$FAIL_COUNT" -gt 0 ]; then
  exit 1
fi
if [ "$SKIP_COUNT" -gt 0 ]; then
  exit 3
fi
exit 0
