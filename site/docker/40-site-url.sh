#!/bin/sh
# Runs from /docker-entrypoint.d before nginx starts. index.html ships with the production origin
# (https://tsoroban.zerotwolabs.xyz) in og:url, og:image and the canonical link; if SITE_URL is set
# to a different origin, rewrite those three to it (or serve on another domain without rebuilding).
set -eu

html=/usr/share/nginx/html/index.html
[ -f "$html" ] || exit 0

current=$(sed -n 's|.*<link rel="canonical" href="\([^"]*\)">.*|\1|p' "$html" | head -n 1)
current=${current%/}

if [ -z "${SITE_URL:-}" ]; then
  echo "site-url: SITE_URL not set, keeping canonical origin ${current:-<none>}"
  exit 0
fi

url=${SITE_URL%/}
if [ -z "$current" ] || [ "$url" = "$current" ]; then
  echo "site-url: canonical origin already ${url}"
  exit 0
fi

old=$(printf '%s' "$current" | sed 's/[.|&]/\\&/g')
new=$(printf '%s' "$url" | sed 's/[&|]/\\&/g')
sed -i "s|${old}|${new}|g" "$html"
echo "site-url: canonical origin ${current} -> ${url}"
