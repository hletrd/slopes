# Self-hosted GitHub Actions runner for hletrd/slopes (static.yml builds the site and publishes it to GitHub Pages).
FROM ghcr.io/actions/actions-runner:latest
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git-lfs && rm -rf /var/lib/apt/lists/*
COPY entrypoint.sh /usr/local/bin/slopes-runner
USER runner
ENTRYPOINT ["/usr/local/bin/slopes-runner"]
