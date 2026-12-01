#!/usr/bin/env bash
# Build the Stageflow image from this checkout and start the local Host via Compose.
# See docs/docker.md (Local try).
set -euo pipefail

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Build the local Dockerfile and start the Compose Host on 127.0.0.1:3847.

Options:
  --sandbox    Also apply docker-compose.sandbox.yml (docker.sock + stageflow-bash)
  --no-build   Skip image rebuild (compose up -d only)
  --down       Stop and remove the Compose stack, then exit
  -h, --help   Show this help

Environment:
  Empty exported GITHUB_TOKEN / GH_TOKEN are unset for the compose invocation so
  values from .env (if present) are not blanked. See docs/docker.md.
EOF
}

err() {
  echo "docker-local-up: $*" >&2
}

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

SANDBOX=0
NO_BUILD=0
DOWN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --sandbox)
      SANDBOX=1
      shift
      ;;
    --no-build)
      NO_BUILD=1
      shift
      ;;
    --down)
      DOWN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      err "unknown option: $1"
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v docker >/dev/null 2>&1; then
  err "docker not found"
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  err "Docker daemon is not reachable (is Docker Desktop / the daemon running?)"
  exit 1
fi

if [[ ! -f "$REPO_ROOT/docker-compose.yml" ]]; then
  err "docker-compose.yml not found at $REPO_ROOT/docker-compose.yml"
  exit 1
fi

COMPOSE=(docker compose -f docker-compose.yml)
if [[ "$SANDBOX" -eq 1 ]]; then
  if [[ ! -f "$REPO_ROOT/docker-compose.sandbox.yml" ]]; then
    err "docker-compose.sandbox.yml not found"
    exit 1
  fi
  COMPOSE+=(-f docker-compose.sandbox.yml)
fi

# Shell env overrides Compose .env; empty tokens blank the container value.
run_compose() {
  env -u GITHUB_TOKEN -u GH_TOKEN "${COMPOSE[@]}" "$@"
}

if [[ "$DOWN" -eq 1 ]]; then
  err "stopping Compose stack"
  run_compose down
  exit 0
fi

if [[ "$NO_BUILD" -eq 1 ]]; then
  err "starting Compose stack (no rebuild)"
  run_compose up -d
else
  err "building image and starting Compose stack"
  run_compose up --build -d
fi

LIVEZ_URL="http://127.0.0.1:3847/livez"
TIMEOUT_SECS="${STAGEFLOW_DOCKER_UP_TIMEOUT:-120}"
err "waiting for ${LIVEZ_URL} (timeout ${TIMEOUT_SECS}s)"

deadline=$((SECONDS + TIMEOUT_SECS))
while (( SECONDS < deadline )); do
  if curl -fsS -o /dev/null --connect-timeout 2 --max-time 5 "$LIVEZ_URL" 2>/dev/null; then
    err "Host is live at http://127.0.0.1:3847"
    err "Control token: ./scripts/docker-control-token.sh"
    exit 0
  fi
  sleep 2
done

err "timed out waiting for ${LIVEZ_URL}"
run_compose logs --tail=80 stageflow >&2 || true
exit 1
