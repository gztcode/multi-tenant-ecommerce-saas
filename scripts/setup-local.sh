#!/usr/bin/env bash
#
# 本机环境初始化（幂等，可重复执行）
#
# 对齐的东西：仓库根 .nvmrc（Node 24）、package.json#engines（npm >= 11）、
# npm workspaces（仓库根一次安装）、api/.env.example 里的端口与库名
# （PostgreSQL 15432 / Redis 16380 / MinIO 19000）。
#
# 它**不**做的事：
#   - 不改 .nvmrc、package.json、.env.example 等受版本管理的基线值；
#   - 不装 docker。缺 docker 时只打印提示：nginx 的容器用例、镜像构建、
#     MinIO 依赖的 e2e/browser job 需要 docker，见 scripts/ci-local.sh 的 SKIP 说明；
#   - 不写死任何密钥：api/.env 只在不存在时从 .env.example 复制。
#
# 用法：
#   scripts/setup-local.sh              # 缺什么补什么
#   scripts/setup-local.sh --force-install   # 无视已有 node_modules 重装依赖
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

FORCE_INSTALL=0
for arg in "$@"; do
  case "$arg" in
    --force-install) FORCE_INSTALL=1 ;;
    -h|--help) sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$arg（可用：--force-install）" >&2; exit 2 ;;
  esac
done

# 结果收集：PASS / SKIP / FAIL（FAIL 只用于「本脚本必须保证」的项目）
declare -a RESULT_LINES=()
record() { RESULT_LINES+=("$(printf '%-28s %-6s %s' "$1" "$2" "$3")"); }
section() { printf '\n=== %s\n' "$1"; }

# 与 api/.env.example、infra/.env.example 同源（可用环境变量覆盖）
PG_HOST="${PG_HOST:-127.0.0.1}"
PG_PORT="${PG_PORT:-15432}"
PG_USER="${PG_USER:-ecommerce}"
PG_PASSWORD="${PG_PASSWORD:-ecommerce}"
REDIS_HOST="${REDIS_HOST:-127.0.0.1}"
REDIS_PORT="${REDIS_PORT:-16380}"
REDIS_PASSWORD="${REDIS_PASSWORD:-ecommerceRedis163}"
MINIO_URL="${MINIO_URL:-http://localhost:19000}"
TARGET_NODE_MAJOR="$(sed 's/^v//' .nvmrc 2>/dev/null | cut -d. -f1)"
TARGET_NODE_MAJOR="${TARGET_NODE_MAJOR:-24}"
TARGET_NPM_MAJOR=11

# ---------------------------------------------------------------- 1. Node / npm

node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
node_minor() { node -p 'process.versions.node.split(".")[1]' 2>/dev/null || echo 0; }
npm_major()  { npm -p 'process.env.npm_config_user_agent' >/dev/null 2>&1; npm -v 2>/dev/null | cut -d. -f1; }

node_satisfied() {
  [ "$(node_major)" -ge "$TARGET_NODE_MAJOR" ] 2>/dev/null
}

install_node_via_tarball() {
  # 没有 nvm 时的兜底：官方二进制装到 /usr/local/lib/nodejs 并切 /usr/local/bin 软链。
  # 只在能拿到 sudo 时执行，装完对新开的 shell 全局生效（比 nvm 更适合非交互环境）。
  local version tarball dir
  version="$(curl -fsSL --max-time 30 https://nodejs.org/dist/index.json \
    | python3 -c "import json,sys; d=json.load(sys.stdin); print(next(x['version'] for x in d if x['version'].startswith('v${TARGET_NODE_MAJOR}.')))")"
  echo "从 nodejs.org 安装 Node $version 到 /usr/local/lib/nodejs"
  tarball="$(mktemp -d)/node-$version-linux-x64.tar.xz"
  curl -fsSL --max-time 600 -o "$tarball" "https://nodejs.org/dist/$version/node-$version-linux-x64.tar.xz"
  sudo mkdir -p /usr/local/lib/nodejs
  sudo tar -xJf "$tarball" -C /usr/local/lib/nodejs
  dir="/usr/local/lib/nodejs/node-$version-linux-x64"
  [ -e /usr/local/bin/node22 ] || sudo mv /usr/local/bin/node /usr/local/bin/node22 2>/dev/null || true
  sudo ln -sfn "$dir/bin/node" /usr/local/bin/node
  sudo ln -sfn "$dir/bin/npm" /usr/local/bin/npm
  sudo ln -sfn "$dir/bin/npx" /usr/local/bin/npx
  hash -r
  rm -rf "$(dirname "$tarball")"
}

ensure_node() {
  section "Node（仓库基线：.nvmrc = $(cat .nvmrc 2>/dev/null || echo 未设置)）"
  if node_satisfied; then
    echo "已满足：node $(node -v)"
    record "Node $(node -v)" PASS "满足 .nvmrc 主版本 $TARGET_NODE_MAJOR"
  else
    echo "当前 node $(node -v 2>/dev/null || echo 未安装)，需要 ${TARGET_NODE_MAJOR}.x"
    if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
      # shellcheck disable=SC1091
      . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
      nvm install "$TARGET_NODE_MAJOR"
      nvm use "$TARGET_NODE_MAJOR"
      nvm alias default "$TARGET_NODE_MAJOR"
      # shellcheck disable=SC1091
      . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
      record "Node $(node -v)" PASS "经 nvm 安装（当前 shell 已生效；新终端需重开或 source nvm.sh）"
    elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
      install_node_via_tarball
      record "Node $(node -v)" PASS "官方二进制 + /usr/local/bin 软链"
    else
      record "Node" FAIL "需要 ${TARGET_NODE_MAJOR}.x：先装 nvm（https://github.com/nvm-sh/nvm）或具备免密 sudo 以便装官方二进制"
      echo "✗ 无法自动安装 Node，后续步骤会失败。" >&2
      exit 1
    fi
  fi

  # api 单测的门槛比 .nvmrc 更细：NestJS 12 是 ESM-only，Jest 走 require(esm)
  # 需要 Node >= 24.9 的 vm.SourceTextModule.prototype.hasAsyncGraph。
  if [ "$(node_major)" -eq 24 ] && [ "$(node_minor)" -lt 9 ]; then
    echo "⚠️  node $(node -v) 低于 24.9：api 单测/Jest 会因缺 hasAsyncGraph 失败，请升到 24.9+"
    record "Node 小版本" FAIL "需 >= 24.9（$(node -v)）"
  fi
}

ensure_npm() {
  section "npm（engines 要求 >= ${TARGET_NPM_MAJOR}）"
  local current
  current="$(npm -v)"
  if [ "$(printf '%s\n%s\n' "$TARGET_NPM_MAJOR.0.0" "$current" | sort -V | head -1)" = "$TARGET_NPM_MAJOR.0.0" ]; then
    echo "已满足：npm $current"
    record "npm $current" PASS ">= $TARGET_NPM_MAJOR"
  else
    echo "升级 npm $current → ${TARGET_NPM_MAJOR}"
    if npm install -g "npm@${TARGET_NPM_MAJOR}"; then
      hash -r
      record "npm $(npm -v)" PASS "已升级"
    else
      record "npm" FAIL "npm install -g npm@${TARGET_NPM_MAJOR} 失败（检查 npm prefix 权限）"
      exit 1
    fi
  fi
}

# ---------------------------------------------------------------- 2. 依赖

ensure_dependencies() {
  section "npm workspaces 依赖（仓库根一次安装）"
  if [ -d node_modules ] && [ "$FORCE_INSTALL" -eq 0 ]; then
    echo "已存在 node_modules，跳过安装（要重装用 --force-install）"
    record "node_modules" SKIP "已存在；如需重装用 --force-install"
  else
    echo "执行 npm install（workspaces 全部工作区）"
    npm install
    record "npm install" PASS "全部工作区依赖已安装"
  fi

  if [ -d api/node_modules/prisma ] || [ -d node_modules/prisma ]; then
    echo "生成 Prisma Client"
    (cd api && npx prisma generate >/dev/null)
    record "prisma generate" PASS "@prisma/client 已生成"
  else
    record "prisma generate" SKIP "api 依赖缺失"
  fi
}

# ---------------------------------------------------------------- 3. 配置文件

ensure_env_files() {
  section "本地 .env（只在缺失时从 .env.example 复制）"
  local created=0 f
  for f in api/.env storefront/.env merchant-admin/.env platform-admin/.env; do
    if [ -f "$f" ]; then
      echo "已存在：$f"
    elif [ -f "$f.example" ]; then
      cp "$f.example" "$f"
      echo "已创建：$f（来自 $f.example）"
      created=$((created + 1))
    else
      echo "⚠️  缺少 $f.example，跳过"
    fi
  done
  if [ "$created" -eq 0 ]; then
    record ".env 文件" PASS "四份均已存在"
  else
    record ".env 文件" PASS "新建 $created 份（来自 .env.example）"
  fi
}

# ---------------------------------------------------------------- 4. 数据库

psql_ready() {
  PGPASSWORD="$PG_PASSWORD" psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" \
    -d postgres -tAc 'select 1' >/dev/null 2>&1
}

docker_postgres_running() {
  command -v docker >/dev/null 2>&1 \
    && docker ps --format '{{.Names}}' 2>/dev/null | grep -qx 'ecommerce-postgres'
}

# 统一入口：本机有 psql 就直连，否则退回 compose 容器内的 psql（AGENTS.md 的写法）
psql_exec() {
  if command -v psql >/dev/null 2>&1 && psql_ready; then
    PGPASSWORD="$PG_PASSWORD" psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -v ON_ERROR_STOP=1 "$@"
  elif docker_postgres_running; then
    docker exec -i ecommerce-postgres psql -U "$PG_USER" -v ON_ERROR_STOP=1 "$@"
  else
    return 1
  fi
}

ensure_databases() {
  section "PostgreSQL（${PG_HOST}:${PG_PORT}）"
  if ! psql_exec -d postgres -tAc 'select 1' >/dev/null 2>&1; then
    echo "✗ 连不上 PostgreSQL（${PG_HOST}:${PG_PORT}）。"
    echo "  本机可用：cd infra && docker compose up -d --wait postgres redis minio"
    echo "  或用发行版包：sudo apt-get install -y postgresql && 把端口改成 ${PG_PORT}"
    record "PostgreSQL" SKIP "不可连；测试库/迁移/e2e 全部跳过"
    return 0
  fi

  local db
  for db in ecommerce ecommerce_test ecommerce_browser; do
    if [ "$(psql_exec -d postgres -tAc "select 1 from pg_database where datname='${db}'" | tr -d '[:space:]')" = "1" ]; then
      echo "已存在：$db"
    else
      psql_exec -d postgres -c "CREATE DATABASE ${db}" >/dev/null
      echo "已创建：$db"
    fi
    # 商品搜索与迁移都依赖 pg_trgm；托管数据库上应用用户常无权建扩展，
    # 所以本地也在建库阶段顺手装上（与 infra/postgres/init-extensions.sql 一致）。
    psql_exec -d "$db" -c 'CREATE EXTENSION IF NOT EXISTS pg_trgm;' >/dev/null
  done
  record "PostgreSQL 三库" PASS "ecommerce / ecommerce_test / ecommerce_browser + pg_trgm"
}

ensure_redis() {
  section "Redis（${REDIS_HOST}:${REDIS_PORT}）"
  if command -v redis-cli >/dev/null 2>&1 \
    && redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" -a "$REDIS_PASSWORD" --no-auth-warning ping 2>/dev/null | grep -q PONG; then
    echo "可用（带 requirepass）"
    record "Redis" PASS "PONG"
  else
    echo "✗ Redis 不可用（api 单测部分用例与 e2e 需要）"
    echo "  本机可用：cd infra && docker compose up -d --wait redis"
    record "Redis" SKIP "不可连；相关 job 会跳过"
  fi
}

# ---------------------------------------------------------------- 5. docker

check_docker() {
  section "docker（可选，仅部分 CI job 需要）"
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    echo "可用：$(docker --version)"
    record "docker" PASS "可用"
  else
    echo "✗ 无 docker。受影响的部分："
    echo "  - ci.yml jobs.images（四个 Dockerfile 真构建 + compose config 校验）"
    echo "  - ci.yml jobs.e2e（media 套件要真实 MinIO）"
    echo "  - ci.yml jobs.browser（Playwright 起真实前后端，不含 docker 本身，但缺 MinIO/依赖时同样受限）"
    echo "  - infra/docker-compose.yml 起的 postgres/redis/minio（本脚本可用本机同名服务替代）"
    record "docker" SKIP "未安装；images/e2e 相关 job 由 ci-local.sh 标 SKIP"
  fi
}

# ---------------------------------------------------------------- 汇总

summary() {
  section "环境就绪情况"
  printf '%-28s %-6s %s\n' '项目' '结果' '说明'
  printf '%-28s %-6s %s\n' '----------------------------' '------' '------------------------------------------'
  local line
  for line in "${RESULT_LINES[@]}"; do echo "$line"; done

  cat <<'TIP'

下一步：
  cd api && npm run prisma:deploy && npm run prisma:seed   # 首次
  scripts/ci-local.sh                                      # 日常校验（跳过重活）
  scripts/ci-local.sh --full                               # 合并前校验（对齐 ci.yml 9 个 job）
TIP
}

ensure_node
ensure_npm
ensure_dependencies
ensure_env_files
ensure_databases
ensure_redis
check_docker
summary
