# Scheduled jobs for ski.atik.kr: webcam scraper, weather, weather map, slope status and the daily webcam audit.
FROM node:26-bookworm-slim AS node

FROM python:3.14-slim
ARG SUPERCRONIC_URL=https://github.com/aptible/supercronic/releases/download/v0.2.52/supercronic-linux-arm64
ARG SUPERCRONIC_SHA256=24b5a952bd025cb4d49f900b9c68e3d7c525e155296b08457cb9bc6514be2a1d
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL "$SUPERCRONIC_URL" -o /usr/local/bin/supercronic \
    && echo "$SUPERCRONIC_SHA256  /usr/local/bin/supercronic" | sha256sum -c - \
    && chmod +x /usr/local/bin/supercronic
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# The job scripts expect the OCI layout: $SLOPES_CRON_HOME/{venv,node/bin,repo,secrets,state,status,weather}.
ENV SLOPES_CRON_HOME=/srv/slopes-cron SLOPES_WEB_ROOT=/var/www/ski SLOPES_SECRETS=/var/www/ski/secrets.json
COPY requirements.txt /tmp/requirements.txt
RUN python -m venv /srv/slopes-cron/venv \
    && /srv/slopes-cron/venv/bin/pip install --no-cache-dir -r /tmp/requirements.txt \
    && mkdir -p /srv/slopes-cron/node/bin && ln -s /usr/local/bin/node /srv/slopes-cron/node/bin/node \
    && useradd --uid 1000 --create-home slopes
COPY crontab /etc/slopes-crontab
COPY entrypoint.sh /usr/local/bin/slopes-cron
USER slopes
ENV PATH=/srv/slopes-cron/venv/bin:$PATH
ENTRYPOINT ["/usr/local/bin/slopes-cron"]
