#!/bin/sh
# Runs from /docker-entrypoint.d before nginx starts: rewrites the relative OG / canonical URLs in
# index.html to absolute ones when SITE_URL is set (e.g. SITE_URL=https://tsoroban.example).
set -eu

html=/usr/share/nginx/html/index.html
if [ ! -f "$html" ]; then
  exit 0
fi

if [ -n "${SITE_URL:-}" ]; then
  url=$(printf '%s' "${SITE_URL%/}" | sed 's/[&|]/\\&/g')
  sed -i "s|content=\"assets/og.png\"|content=\"${url}/assets/og.png\"|; s|href=\"\./\"|href=\"${url}/\"|; s|content=\"\./\"|content=\"${url}/\"|" "$html"
  echo "site-url: absolute URLs -> ${url}"
else
  echo "site-url: SITE_URL not set, keeping relative OG/canonical URLs"
fi
