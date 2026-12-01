#!/usr/bin/env bash
# Print the Host control token from the local Compose (or named) container.
# See docs/docker.md — token lives at /data/control-token inside the container.
set -euo pipefail

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Print the Stageflow control token for the running local Docker Host.
Stdout is the token only (no trailing commentary) so you can:

  export STAGEFLOW_CONTROL_TOKEN="\$(./scripts/docker-control-token.sh)"

Options:
  --container NAME   docker exec target (default: resolve Compose service stageflow)
  --project NAME     Compose project name (-p); default is the directory name
  -h, --help         Show this help
EOF
}

err() {
  echo "docker-control-token: $*" >&2
}

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

CONTAINER=""
COMPOSE_PROJECT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --container)
      CONTAINER="${2:?--container requires a value}"
      shift 2
      ;;
    --project)
      COMPOSE_PROJECT="${2:?--project requires a value}"
      shift 2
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

if [[ -z "$CONTAINER" ]]; then
  COMPOSE=(docker compose -f "$REPO_ROOT/docker-compose.yml")
  if [[ -n "$COMPOSE_PROJECT" ]]; then
    COMPOSE+=(-p "$COMPOSE_PROJECT")
  fi
  set +e
  CONTAINER="$("${COMPOSE[@]}" ps -q stageflow 2>/dev/null | head -n 1)"
  set -e
  if [[ -z "$CONTAINER" ]]; then
    # Fallback: container named stageflow (plain docker run --name stageflow)
    if docker inspect stageflow >/dev/null 2>&1; then
      CONTAINER="stageflow"
    fi
  fi
fi

if [[ -z "$CONTAINER" ]]; then
  err "no running stageflow container found (start with ./scripts/docker-local-up.sh)"
  exit 1
fi

set +e
TOKEN="$(docker exec "$CONTAINER" cat /data/control-token 2>/dev/null | tr -d '\r\n')"
ec=$?
set -e

if [[ $ec -ne 0 || -z "$TOKEN" ]]; then
  err "failed to read /data/control-token from container ${CONTAINER}"
  err "if this is the first start, check: docker logs ${CONTAINER} | grep -F 'Control token:'"
  exit 1
fi

if [[ ${#TOKEN} -lt 32 ]]; then
  err "token from container is shorter than 32 characters (got ${#TOKEN})"
  exit 1
fi

printf '%s\n' "$TOKEN"
