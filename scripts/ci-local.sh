#!/usr/bin/env bash
#
# 本地复刻 .github/workflows/ci.yml 的 9 个 job
#
# 设计原则：
#   1. 能真跑的跑真实检查（命令、环境变量、覆盖率开关一律照抄 ci.yml），
#      **不用 `|| true` / `continue-on-error` 掩盖失败**；
#   2. 缺前置条件的 job 标 SKIP 并写清「缺什么、怎么补」，不伪装成通过；
#   3. 最后输出汇总表，直接贴进 PR 的「验证」一节（见 .github/pull_request_template.md）。
#
# 与 CI 的已知差异（本机限制，不是放宽标准）：
#   - env 取自 api/.env（本机 Redis 带 requirepass，CI 的 service 容器没有密码）；
#   - jobs.images 需要 docker；jobs.e2e 需要 MinIO；jobs.browser 需要 Playwright 浏览器，
#     任一缺失即 SKIP；
#   - jobs.security 在临时目录装根依赖后再扫，避免 `npm ci` 清掉工作区的 node_modules。
#
# 用法：
#   scripts/ci-local.sh            # 全部 job，但 e2e / browser 标记 SKIP（日常提交流程）
#   scripts/ci-local.sh --full     # 9 个 job 全跑（合并前，PR 汇总表以此为准）
#   scripts/ci-local.sh --keep-logs   # 保留日志目录（默认失败时才提示路径，成功也保留）
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

FULL=0
for arg in "$@"; do
  case "$arg" in
    --full) FULL=1 ;;
    --keep-logs) KEEP_LOGS=1 ;;
    -h|--help) sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$arg（可用：--full / --keep-logs）" >&2; exit 2 ;;
  esac
done
KEEP_LOGS="${KEEP_LOGS:-0}"

LOG_DIR="${CI_LOCAL_LOG_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/ci-local-XXXXXX")}"
mkdir -p "$LOG_DIR"

PG_HOST="${PG_HOST:-127.0.0.1}"
PG_PORT="${PG_PORT:-15432}"
PG_USER="${PG_USER:-ecommerce}"
PG_PASSWORD="${PG_PASSWORD:-ecommerce}"
REDIS_HOST="${REDIS_HOST:-127.0.0.1}"
REDIS_PORT="${REDIS_PORT:-16380}"
REDIS_PASSWORD="${REDIS_PASSWORD:-ecommerceRedis163}"
MINIO_URL="${MINIO_URL:-http://localhost:19000}"

# ---------------------------------------------------------------- 环境变量
# 与 ci.yml 各 job 的 env 对齐；本机额外从 api/.env 取值（Redis 密码、库地址）。
if [ -f api/.env ]; then
  set -a
  # shellcheck disable=SC1091
  . api/.env
  set +a
fi
# ⚠️ api/.env 里的 NODE_ENV=development / PORT=3000 是**后端**用的，不能漏给前端：
#    `next build` 看到非标准 NODE_ENV 会按开发模式预渲染，storefront 的
#    /_global-error 直接报 `Cannot read properties of null (reading 'useContext')`。
#    CI 里前端构建环境是干净的，本地也不该带进去。
unset NODE_ENV PORT
export DATABASE_URL="${DATABASE_URL:-postgresql://ecommerce:ecommerce@localhost:15432/ecommerce?schema=public}"
export DATABASE_URL_TEST="${DATABASE_URL_TEST:-postgresql://ecommerce:ecommerce@localhost:15432/ecommerce_test?schema=public}"
export REDIS_URL="${REDIS_URL:-redis://:${REDIS_PASSWORD}@${REDIS_HOST}:${REDIS_PORT}}"
export JWT_SECRET="${JWT_SECRET:-ci-only-jwt-secret-0123456789abcdef}"
export PAYOUT_ACCOUNT_ENCRYPTION_KEY="${PAYOUT_ACCOUNT_ENCRYPTION_KEY:-ci-only-payout-encryption-key-0123456789}"

# ---------------------------------------------------------------- 通用小工具

have_docker() { command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; }

have_postgres() {
  command -v psql >/dev/null 2>&1 || return 1
  PGPASSWORD="$PG_PASSWORD" psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d postgres -tAc 'select 1' >/dev/null 2>&1
}

have_redis() {
  command -v redis-cli >/dev/null 2>&1 || return 1
  redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" -a "$REDIS_PASSWORD" --no-auth-warning ping 2>/dev/null | grep -q PONG
}

have_minio() { curl -fsS --max-time 3 "$MINIO_URL/minio/health/live" >/dev/null 2>&1; }

skip() { echo "SKIP: $*"; exit 78; }

# ---------------------------------------------------------------- 各 job

job_api() {
  echo "== node $(node -v) / npm $(npm -v)"
  have_postgres || skip "PostgreSQL ${PG_HOST}:${PG_PORT} 不可连，测试库迁移无法执行（cd infra && docker compose up -d --wait postgres）"
  have_redis || echo "⚠️  Redis 不可连：部分单测依赖队列会失败（照实报错，不跳过）"

  cd api
  echo "== npx prisma generate"
  npx prisma generate || return 1
  echo "== npx tsc --noEmit"
  npx tsc --noEmit || return 1
  echo "== npm run lint"
  npm run lint || return 1
  # ci.yml 用 test:cov：覆盖率门禁只在 --coverage 时生效，用 npm test 等于门禁不存在
  echo "== npm run test:cov"
  npm run test:cov || return 1
}

job_frontend() {
  local project subdomain
  for pair in "storefront:demo" "merchant-admin:" "platform-admin:"; do
    project="${pair%%:*}"
    subdomain="${pair#*:}"
    echo "== [$project] tsc --noEmit"
    ( cd "$project" && npx tsc --noEmit ) || return 1
    echo "== [$project] npm test"
    ( cd "$project" && npm test ) || return 1
    echo "== [$project] npm run lint"
    ( cd "$project" && npm run lint ) || return 1
    echo "== [$project] npm run build（NEXT_PUBLIC_TENANT_SUBDOMAIN='${subdomain}'）"
    ( cd "$project" && NEXT_PUBLIC_TENANT_SUBDOMAIN="$subdomain" \
        AUTH_SECRET="${AUTH_SECRET:-ci-auth-secret-with-enough-entropy}" \
        AUTH_TRUST_HOST=true npm run build ) || return 1
  done
}

job_shared() {
  echo "== [packages/frontend-shared] tsc --noEmit"
  ( cd packages/frontend-shared && npx tsc --noEmit ) || return 1
  echo "== [packages/frontend-shared] npm test"
  ( cd packages/frontend-shared && npm test ) || return 1
}

job_docs-links() {
  echo "== shasum -a 256 -c scripts/check-docs-links.py.sha256"
  shasum -a 256 -c scripts/check-docs-links.py.sha256 || return 1
  echo "== python3 scripts/check-docs-links.py --all（$(python3 -V 2>&1)）"
  python3 scripts/check-docs-links.py --all || return 1
}

job_nginx() {
  echo "== node --test infra/nginx/prod-conf.render.test.mjs"
  node --test infra/nginx/prod-conf.render.test.mjs || return 1
}

job_images() {
  have_docker || skip "本机无 docker（docker info 失败），四个 Dockerfile 与 compose config 无法真构建"
  local name dockerfile
  for pair in "api:api/Dockerfile" "storefront:storefront/Dockerfile" \
              "merchant-admin:merchant-admin/Dockerfile" "platform-admin:platform-admin/Dockerfile"; do
    name="${pair%%:*}"; dockerfile="${pair#*:}"
    echo "== docker build $dockerfile"
    docker build --progress=plain -f "$dockerfile" -t "ci-$name:local" . || return 1
  done
  echo "== docker compose config（prod overlay 插值校验）"
  BASE_DOMAIN=ci-placeholder.example.com \
    docker compose -f infra/docker-compose.yml -f infra/docker-compose.prod.yml config >/dev/null || return 1
}

job_e2e() {
  have_postgres || skip "PostgreSQL 不可连，e2e 依赖测试库 ecommerce_test"
  have_redis || skip "Redis 不可连，e2e 的 BullMQ 队列无法运行"
  have_minio || skip "MinIO ${MINIO_URL} 不可用（media 套件会真实 PUT）；本机无 docker 且 dl.min.io 二进制已下架"

  cd api
  export DATABASE_URL="$DATABASE_URL_TEST"
  export BULLMQ_PREFIX=bull-e2e
  echo "== npx prisma generate"
  npx prisma generate || return 1
  echo "== npx prisma migrate deploy（测试库）"
  npx prisma migrate deploy || return 1
  echo "== npm run test:cov:e2e"
  npm run test:cov:e2e || return 1
}

job_security() {
  local tmp
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/ci-local-security-XXXXXX")"
  cp package.json package-lock.json "$tmp"/
  cp .github/audit-ci.jsonc "$tmp"/
  echo "== npm ci --workspaces=false --ignore-scripts（隔离目录，避免清掉工作区 node_modules）"
  ( cd "$tmp" && npm ci --workspaces=false --ignore-scripts ) || { rm -rf "$tmp"; return 1; }
  # 必须显式 registry：npmmirror / 腾讯镜像没有 npm audit 的批量漏洞接口，
  # 用默认 registry 会直接报 "Invocation of npm audit failed"。
  echo "== npx audit-ci --config .github/audit-ci.jsonc --registry=https://registry.npmjs.org"
  local audit_out rc advs
  audit_out="$( cd "$tmp" && npx audit-ci --config audit-ci.jsonc --registry=https://registry.npmjs.org 2>&1 )"
  rc=$?
  printf '%s\n' "$audit_out"
  if [ "$rc" -ne 0 ]; then
    # 把命中的公告编号带进汇总表：CI 红的时候看一行就知道该改 lockfile 还是补白名单
    advs="$(printf '%s\n' "$audit_out" | grep -E '^GHSA-' | paste -sd ' ' -)"
    echo "NOTE: audit-ci 卡门：${advs:-high/critical 公告（见上方报告）}——按 .github/audit-ci.jsonc 的白名单纪律处理"
  fi
  rm -rf "$tmp"
  return $rc
}

job_browser() {
  have_postgres || skip "PostgreSQL 不可连，浏览器 e2e 用独立库 ecommerce_browser"
  have_redis || skip "Redis 不可连，浏览器 e2e 的后端会起 BullMQ"
  command -v npx >/dev/null 2>&1 || skip "缺 npx"

  echo "== npx playwright install chromium（已装则秒过；CI 用的是 --with-deps）"
  # 本机到 cdn.playwright.dev 只有 ~10%/5 分钟的龟速时，可换国内镜像：
  #   export PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
  echo "   PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_DOWNLOAD_HOST:-（默认官方 CDN）}"
  if ! ( cd e2e-browser && npx playwright install chromium ); then
    skip "Playwright 浏览器下载失败（离线/代理限制），browser job 无法执行"
  fi
  echo "== npm test --workspace @ecom/browser-e2e"
  npm test --workspace @ecom/browser-e2e || return 1
}

# ---------------------------------------------------------------- 调度与汇总

JOBS=(api frontend shared docs-links nginx images e2e security browser)

declare -a SUMMARY=()
FAIL_COUNT=0

run_job() {
  local name="$1" log="$LOG_DIR/$name.log" start end rc note status
  if [ "$FULL" -eq 0 ] && { [ "$name" = "e2e" ] || [ "$name" = "browser" ]; }; then
    SUMMARY+=("$(printf '%-10s | %-4s | %5s | %s' "$name" SKIP "-" "未加 --full：重活跳过（合并前请跑 --full）")")
    printf '[SKIP] %-10s 未加 --full\n' "$name"
    return 0
  fi

  printf '[RUN ] %-10s ...\n' "$name"
  start=$(date +%s)
  ( "job_$name" ) >"$log" 2>&1
  rc=$?
  end=$(date +%s)

  if [ "$rc" -eq 0 ]; then
    status=PASS; note="全部步骤通过"
  elif [ "$rc" -eq 78 ]; then
    status=SKIP; note="$(grep -m1 '^SKIP: ' "$log" | sed 's/^SKIP: //')"
    [ -n "$note" ] || note="缺少前置条件（见日志）"
  else
    # job 可以用一行 `NOTE: ...` 指定失败摘要；没有就退回日志最后一行（去掉空行）
    local tailmsg
    tailmsg="$(grep -m1 '^NOTE: ' "$log" | sed 's/^NOTE: //')"
    if [ -z "$tailmsg" ]; then
      tailmsg="$(grep -v '^[[:space:]]*$' "$log" | tail -n 1 | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-90)"
    fi
    status=FAIL; note="退出码 $rc：${tailmsg:-见 $log}"
    FAIL_COUNT=$((FAIL_COUNT + 1))
  fi

  SUMMARY+=("$(printf '%-10s | %-4s | %4ss | %s' "$name" "$status" "$((end - start))" "$note")")
  printf '[%s] %-10s %ss — %s\n' "$status" "$name" "$((end - start))" "$note"
  if [ "$status" = "FAIL" ]; then
    echo "---- 失败尾部（$log）----"
    tail -n 25 "$log"
    echo "--------------------------"
  fi
}

echo "本地 CI（$([ "$FULL" -eq 1 ] && echo '--full：9 个 job' || echo '默认：跳过 e2e/browser')），日志目录：$LOG_DIR"
echo "node $(node -v) / npm $(npm -v)"
for name in "${JOBS[@]}"; do
  run_job "$name"
done

echo
echo "================ 汇总表（贴进 PR 的「验证」一节） ================"
printf '%-10s | %-4s | %-5s | %s\n' 'job' '结果' '耗时' '说明'
printf '%-10s-|-%s-|-%s-|-%s\n' '----------' '----' '-----' '--------------------------------------------'
for line in "${SUMMARY[@]}"; do echo "$line"; done
echo "================================================================"
echo "本地限制：docker=$(have_docker && echo 有 || echo 无) / postgres=$(have_postgres && echo 有 || echo 无) / redis=$(have_redis && echo 有 || echo 无) / minio=$(have_minio && echo 有 || echo 无)"

if [ "$FAIL_COUNT" -gt 0 ]; then
  echo "✗ 有 $FAIL_COUNT 个 job 失败；日志在 $LOG_DIR"
  exit 1
fi
if [ "$KEEP_LOGS" -eq 0 ]; then
  echo "日志保留在 $LOG_DIR（不需要可自行删除）"
fi
exit 0
