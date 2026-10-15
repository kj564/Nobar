#!/bin/bash
# Deploy Nobar stack: Cloudflare Worker + Cloudflare Pages + Deno Deploy
#
# Usage:
#   CLOUDFLARE_API_TOKEN=cf_xxx CLOUDFLARE_ACCOUNT_ID=acct_xxx DENO_DEPLOY_TOKEN=ddo_xxx \
#     ./deploy-all.sh
#
# Requires: bun, npx (wrangler), deployctl (deno)
# Installs wrangler + deployctl automatically if missing.

set -e

cd "$(dirname "$0")/.."

CF_TOKEN="${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN required}"
CF_ACCOUNT="${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID required}"
DENO_TOKEN="${DENO_DEPLOY_TOKEN:-}"

echo "=========================================="
echo "  Nobar Stack Deployment"
echo "=========================================="
echo "Cloudflare Account: $CF_ACCOUNT"
echo ""

# ─── Step 1: Deploy cdn-proxy Worker to Cloudflare ────────────────────
echo "=== [1/3] Deploying cdn-proxy Worker to Cloudflare ==="
cd mini-services/cdn-proxy
bun install --silent
CLOUDFLARE_API_TOKEN="$CF_TOKEN" CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT" \
  npx wrangler deploy --name nobar-cdn-proxy 2>&1 | tail -15
WORKER_URL=$(CLOUDFLARE_API_TOKEN="$CF_TOKEN" CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT" \
  npx wrangler deployments list --name nobar-cdn-proxy 2>&1 | grep -oE 'https://[a-z0-9-]+\.workers\.dev' | head -1)
echo "Worker URL: ${WORKER_URL:-https://nobar-cdn-proxy.<sub>.workers.dev}"
cd ../..

# ─── Step 2: Build + deploy static to Cloudflare Pages ───────────────
echo ""
echo "=== [2/3] Building static export + deploying to Cloudflare Pages ==="
NEXT_PUBLIC_TMDB_API_KEY=a3ce3ae3ddb29e9417ffcc2889becf9b \
NEXT_PUBLIC_BASE_PATH="" \
NEXT_PUBLIC_CDN_PROXY_URL="${WORKER_URL:-https://nobar-cdn-proxy.ukhelda.workers.dev}" \
BUILD_STATIC=true \
  bun run build 2>&1 | tail -10

# SPA fallback
cp out/index.html out/404.html
touch out/.nojekyll

CLOUDFLARE_API_TOKEN="$CF_TOKEN" CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT" \
  npx wrangler pages deploy out --project-name=nobar 2>&1 | tail -10

# ─── Step 3: Deploy MP4 proxy to Deno Deploy (if token provided) ─────
if [ -n "$DENO_TOKEN" ]; then
  echo ""
  echo "=== [3/3] Deploying MP4 proxy to Deno Deploy ==="
  if ! command -v deployctl >/dev/null 2>&1; then
    echo "Installing deployctl..."
    curl -fsSL https://deno.land/install.sh | sh
    export PATH="$HOME/.deno/bin:$PATH"
  fi
  cd mini-services/mp4-proxy
  DENO_DEPLOY_TOKEN="$DENO_TOKEN" \
    deployctl deploy --project=nobar-mp4-proxy --entrypoint=deno.ts --prod 2>&1 | tail -10
  cd ../..
  echo "MP4 proxy URL: https://nobar-mp4-proxy.deno.dev"
else
  echo ""
  echo "=== [3/3] Skipping Deno Deploy (DENO_DEPLOY_TOKEN not set) ==="
  echo "MP4 fallback won't work in production without Deno proxy."
  echo "Get a token at https://dash.deno.com → Settings → Access Tokens"
fi

echo ""
echo "=========================================="
echo "  Deployment complete!"
echo "=========================================="
echo ""
echo "Production URLs:"
echo "  App:        https://nobar.pages.dev"
echo "  Worker:     ${WORKER_URL:-https://nobar-cdn-proxy.<sub>.workers.dev}"
[ -n "$DENO_TOKEN" ] && echo "  MP4 proxy:  https://nobar-mp4-proxy.deno.dev"
echo ""
echo "Next steps:"
echo "  1. Set GitHub Secrets for auto-deploy on push:"
echo "     CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID,"
echo "     NEXT_PUBLIC_CDN_PROXY_URL, DENO_DEPLOY_TOKEN"
echo "  2. (optional) Add custom domain in CF Pages dashboard"
