FROM nginx:stable-alpine

# Public origin used for the absolute OG / canonical URLs (set it in Dokploy).
ENV SITE_URL=""

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/40-site-url.sh /docker-entrypoint.d/40-site-url.sh
RUN chmod 0755 /docker-entrypoint.d/40-site-url.sh

COPY index.html /usr/share/nginx/html/index.html
COPY assets /usr/share/nginx/html/assets

EXPOSE 80
