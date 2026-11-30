FROM nginxinc/nginx-unprivileged:1.30-alpine

COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html /srv/peilige/index.html
COPY css/ /srv/peilige/css/
COPY js/ /srv/peilige/js/
COPY assets/ /srv/peilige/assets/
