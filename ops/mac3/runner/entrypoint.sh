#!/bin/sh
# Registers once with RUNNER_TOKEN (a registration token, valid for an hour) and keeps the registration in /state,
# so later restarts need no token. To register again: empty runner-data/ and set a fresh RUNNER_TOKEN in .env.
set -eu
cd /home/runner
if [ -f /state/.runner ]; then
  cp /state/.runner /state/.credentials /state/.credentials_rsaparams .
else
  ./config.sh --unattended --replace --url https://github.com/hletrd/slopes --token "${RUNNER_TOKEN:?first start needs RUNNER_TOKEN}" \
    --name mac3-slopes --labels mac3 --work _work
  cp .runner .credentials .credentials_rsaparams /state/
fi
exec ./run.sh
