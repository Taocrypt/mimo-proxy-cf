#!/usr/bin/env bash
# ══════════════════════════════════════════════════════════
#  MiMo Proxy — Cloudflare Workers 一键部署
#
#  用法：
#    bash deploy-cloudflare.sh         交互式部署
#    MIMO_PROXY_KEY=xxx bash deploy-cloudflare.sh  非交互
#
#  前提：Node.js >= 18 + npm
#  自动登录 Cloudflare → 写入 secrets → 发布 Worker
# ══════════════════════════════════════════════════════════
set -euo pipefail

cd "$(dirname "$0")"

need_command() {
  local name="$1" hint="$2"
  if ! command -v "$name" >/dev/null 2>&1; then
    echo "[x] $name was not found. $hint" >&2
    exit 1
  fi
}

random_hex() {
  node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"
}

need_command node "Install Node.js 18+ first: https://nodejs.org/"
need_command npm  "Install npm with Node.js first."

echo "[ok] Node.js $(node -v)"
echo "[ok] npm $(npm -v)"

# ── 收集配置 ────────────────────────────────────────
PROXY_KEY="${MIMO_PROXY_KEY:-}"

if [[ -z "$PROXY_KEY" ]]; then
  DEFAULT_KEY="sk-mimo-$(random_hex 16)"
  read -r -p "Input MIMO_PROXY_KEY, or press Enter to use random: " INPUT_KEY
  PROXY_KEY="${INPUT_KEY:-$DEFAULT_KEY}"
fi

# Client Seed — 不提供也没关系，worker 会用 PROXY_KEY hash 替代
CLIENT_SEED="${MIMO_CLIENT_SEED:-}"
if [[ -z "$CLIENT_SEED" ]]; then
  DEFAULT_SEED="mimo-cf-seed-$(random_hex 16)"
  read -r -p "Input MIMO_CLIENT_SEED (optional), or press Enter for random: " INPUT_SEED
  CLIENT_SEED="${INPUT_SEED:-$DEFAULT_SEED}"
fi

echo ""
echo "═ Proxy Key : $PROXY_KEY"
echo "═ Client Seed: $CLIENT_SEED"
echo ""

# ── 登录 Cloudflare ─────────────────────────────────
if ! npx wrangler@latest whoami >/dev/null 2>&1; then
  echo "[login] Opening Cloudflare login..."
  npx wrangler@latest login
fi

# ── 写入 secrets ────────────────────────────────────
echo "[secret] MIMO_PROXY_KEY"
printf '%s' "$PROXY_KEY" | npx wrangler@latest secret put MIMO_PROXY_KEY

echo "[secret] MIMO_CLIENT_SEED"
printf '%s' "$CLIENT_SEED" | npx wrangler@latest secret put MIMO_CLIENT_SEED

# ── 发布 ────────────────────────────────────────────
echo "[deploy] Deploying Cloudflare Worker..."
npx wrangler@latest deploy

echo ""
echo "[done] 部署完成！"
echo ""
echo "  Worker URL: 查看上方 Wrangler 输出的 URL"
echo "  Authorization: Bearer $PROXY_KEY"
echo "  Base URL:     https://<your-worker>.<subdomain>.workers.dev/v1"
echo ""
echo "  curl 测试:"
echo "    curl https://<your-worker>.<subdomain>.workers.dev/v1/chat/completions \\"
echo "      -H \"Authorization: Bearer $PROXY_KEY\" \\"
echo "      -H \"Content-Type: application/json\" \\"
echo '      -d '\''{"model":"mimo-auto","messages":[{"role":"user","content":"hi"}]}'\'''
