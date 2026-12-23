#!/bin/sh
# Starts talon on this server, or updates it after a `git pull`.
#   API_DOMAIN=api.example.com deploy/up.sh
# The address is remembered: later runs need no argument.
set -eu
cd "$(dirname "$0")/.."

if [ ! -f bot/.env ]; then
  echo "bot/.env is missing. Copy it from your computer first (see docs/hosting.md)." >&2
  exit 1
fi
if [ -z "${API_DOMAIN:-}" ] && [ -f deploy/.env ]; then
  API_DOMAIN="$(sed -n 's/^API_DOMAIN=//p' deploy/.env)"
fi
if [ -z "${API_DOMAIN:-}" ]; then
  echo "Say where the API is served, for example: API_DOMAIN=api.example.com deploy/up.sh" >&2
  exit 1
fi

mkdir -p bot/keys bot/data
# The container runs as the user who owns these files.
printf 'API_DOMAIN=%s\nHOST_UID=%s\nHOST_GID=%s\n' "$API_DOMAIN" "$(id -u)" "$(id -g)" > deploy/.env

docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps
echo
echo "The API will answer at https://$API_DOMAIN/api/state within a minute."
echo "Logs: docker compose -f deploy/docker-compose.yml logs -f bot"
