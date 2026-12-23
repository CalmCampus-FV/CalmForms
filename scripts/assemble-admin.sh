#!/usr/bin/env bash
# Builds dist-admin/: the admin app plus the shared files it imports (tokens, forms modules, brand
# assets), ready for a static host on its own origin (Cloudflare Pages: build command
# `bash scripts/assemble-admin.sh`, output directory `dist-admin`). It only copies files.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf dist-admin && mkdir -p dist-admin/forms dist-admin/assets
cp admin/*.html admin/*.js admin/*.css dist-admin/
cp docs/tokens.css dist-admin/
cp docs/forms/*.js docs/forms/*.css dist-admin/forms/
cp -R docs/assets/brand docs/assets/fonts docs/assets/screens dist-admin/assets/
cp docs/assets/og-image.png dist-admin/assets/
# The admin is served from the root of its own origin, so its page and the shared files sit side by side.
# Security headers for every file (Cloudflare Workers static assets read _headers). The CSP matches the
# meta CSP in admin/index.html and adds frame-ancestors, which a meta tag can't carry. connect-src names the
# one Supabase project (admin/config.js); local development uses /supabase on the same origin ('self').
# The page itself is never cached, so a sign-out or a deploy takes effect at once.
cat > dist-admin/_headers <<'EOF'
/*
  X-Robots-Tag: noindex, nofollow
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https://ollgltkprkydgqepzrrx.supabase.co; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'
  Strict-Transport-Security: max-age=63072000; includeSubDomains
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=(), browsing-topics=()
  Cross-Origin-Opener-Policy: same-origin
/
  Cache-Control: no-store
/index.html
  Cache-Control: no-store
EOF
echo "dist-admin ready"
