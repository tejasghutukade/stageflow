#!/usr/bin/env bash
# Build the Stageflow image and prove the container becomes live (/livez).
# Mandatory bar: GET /livez → 200. Does not use sf doctor as the health probe.
set -euo pipefail

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Build the Stageflow Docker image (host arch), run it with a temp volume and
control token, poll GET /livez until 200, then tear down. Then run the two
compose modes: default (no control token, unauthenticated bind opted in) and
opt-in (STAGEFLOW_REQUIRE_CONTROL_TOKEN=1, which must mint a token even with
the unauthenticated bind opted in).

Options:
  --timeout SECS     Max seconds to wait for /livez (default: 120)
  --image NAME       Image tag to build/run (default: stageflow:smoke)
  --host-port PORT   Host port to publish (default: ephemeral / random)
  --readyz           Stretch: also require GET /readyz → 200 after livez
  --check-build-sha  Stretch: GET /api/health with token; assert build_sha
                     matches STAGEFLOW_BUILD_SHA baked into the image
  -h, --help         Show this help

Environment:
  STAGEFLOW_BUILD_SHA  Override git SHA baked into the image
  SMOKE_TIMEOUT        Same as --timeout
  SMOKE_IMAGE          Same as --image
  SMOKE_HOST_PORT      Same as --host-port (0 = ephemeral)

Exit 0 on success; non-zero on failure with a clear message on stderr.
EOF
}

err() {
  echo "docker-smoke: $*" >&2
}

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    err "required command not found: $1"
    exit 1
  fi
}

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${SMOKE_IMAGE:-stageflow:smoke}"
TIMEOUT_SECS="${SMOKE_TIMEOUT:-120}"
HOST_PORT="${SMOKE_HOST_PORT:-0}"
CHECK_READYZ=0
CHECK_BUILD_SHA=0
CONTAINER_ID=""
VOLUME_NAME=""
MINT_ID=""
MINT_VOLUME=""
OPEN_ID=""
OPEN_VOLUME=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --timeout)
      TIMEOUT_SECS="${2:?--timeout requires a value}"
      shift 2
      ;;
    --image)
      IMAGE="${2:?--image requires a value}"
      shift 2
      ;;
    --host-port)
      HOST_PORT="${2:?--host-port requires a value}"
      shift 2
      ;;
    --readyz)
      CHECK_READYZ=1
      shift
      ;;
    --check-build-sha)
      CHECK_BUILD_SHA=1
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

need_cmd docker
need_cmd curl
need_cmd git

if ! docker info >/dev/null 2>&1; then
  err "Docker daemon is not reachable (is Docker Desktop / the daemon running?)"
  exit 1
fi

if [[ ! -f "${REPO_ROOT}/Dockerfile" ]]; then
  err "Dockerfile not found at ${REPO_ROOT}/Dockerfile"
  exit 1
fi

BUILD_SHA="${STAGEFLOW_BUILD_SHA:-$(git -C "$REPO_ROOT" rev-parse HEAD)}"
if [[ -z "$BUILD_SHA" || "$BUILD_SHA" == "unknown" ]]; then
  err "STAGEFLOW_BUILD_SHA resolved empty/unknown; pass STAGEFLOW_BUILD_SHA or run inside a git checkout"
  exit 1
fi

generate_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import secrets; print(secrets.token_hex(32))'
  else
    err "need openssl or python3 to generate a control token"
    exit 1
  fi
}

CONTROL_TOKEN="$(generate_token)"
if [[ ${#CONTROL_TOKEN} -lt 32 ]]; then
  err "generated control token is shorter than 32 characters"
  exit 1
fi

VOLUME_NAME="stageflow-smoke-$(date +%s)-$$"
CONTAINER_NAME="stageflow-smoke-$$"

cleanup() {
  local ec=$?
  if [[ -n "$CONTAINER_ID" ]]; then
    docker rm -f "$CONTAINER_ID" >/dev/null 2>&1 || true
  elif docker inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
  if [[ -n "$VOLUME_NAME" ]]; then
    docker volume rm -f "$VOLUME_NAME" >/dev/null 2>&1 || true
  fi
  if [[ -n "$MINT_ID" ]]; then
    docker rm -f "$MINT_ID" >/dev/null 2>&1 || true
  fi
  if [[ -n "$MINT_VOLUME" ]]; then
    docker volume rm -f "$MINT_VOLUME" >/dev/null 2>&1 || true
  fi
  if [[ -n "$OPEN_ID" ]]; then
    docker rm -f "$OPEN_ID" >/dev/null 2>&1 || true
  fi
  if [[ -n "$OPEN_VOLUME" ]]; then
    docker volume rm -f "$OPEN_VOLUME" >/dev/null 2>&1 || true
  fi
  exit "$ec"
}
trap cleanup EXIT

err "building image ${IMAGE} (STAGEFLOW_BUILD_SHA=${BUILD_SHA})"
docker build \
  --build-arg "STAGEFLOW_BUILD_SHA=${BUILD_SHA}" \
  -t "$IMAGE" \
  "$REPO_ROOT"

err "creating volume ${VOLUME_NAME}"
docker volume create "$VOLUME_NAME" >/dev/null

err "starting container (STAGEFLOW_HOME=/data, TMPDIR=/tmp/stageflow, port ${HOST_PORT}:3847)"
CONTAINER_ID="$(
  docker run -d \
    --name "$CONTAINER_NAME" \
    -e STAGEFLOW_HOME=/data \
    -e STAGEFLOW_CREDENTIAL_HOME=/data \
    -e TMPDIR=/tmp/stageflow \
    -e SQLITE_TMPDIR=/data/tmp \
    -e "STAGEFLOW_CONTROL_TOKEN=${CONTROL_TOKEN}" \
    -v "${VOLUME_NAME}:/data" \
    -p "${HOST_PORT}:3847" \
    "$IMAGE"
)"

MAPPED_PORT="$(
  docker port "$CONTAINER_ID" 3847/tcp \
    | head -n 1 \
    | sed -E 's/.*:([0-9]+)$/\1/'
)"
if [[ -z "$MAPPED_PORT" || ! "$MAPPED_PORT" =~ ^[0-9]+$ ]]; then
  err "failed to resolve published host port for 3847/tcp"
  docker logs "$CONTAINER_ID" >&2 || true
  exit 1
fi

LIVEZ_URL="http://127.0.0.1:${MAPPED_PORT}/livez"
err "polling ${LIVEZ_URL} (timeout ${TIMEOUT_SECS}s)"

deadline=$((SECONDS + TIMEOUT_SECS))
livez_ok=0
last_curl_ec=1
last_http=""
while (( SECONDS < deadline )); do
  set +e
  last_http="$(curl -fsS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 5 "$LIVEZ_URL" 2>/dev/null)"
  last_curl_ec=$?
  set -e
  if [[ $last_curl_ec -eq 0 && "$last_http" == "200" ]]; then
    livez_ok=1
    break
  fi
  sleep 2
done

if [[ $livez_ok -ne 1 ]]; then
  err "timed out waiting for /livez → 200 at ${LIVEZ_URL} (last http=${last_http:-none} curl_ec=${last_curl_ec})"
  err "container logs:"
  docker logs "$CONTAINER_ID" >&2 || true
  exit 1
fi

err "/livez returned 200"

if [[ $CHECK_READYZ -eq 1 ]]; then
  READYZ_URL="http://127.0.0.1:${MAPPED_PORT}/readyz"
  err "stretch: polling ${READYZ_URL}"
  ready_deadline=$((SECONDS + 60))
  ready_ok=0
  while (( SECONDS < ready_deadline )); do
    set +e
    code="$(curl -fsS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 5 "$READYZ_URL" 2>/dev/null)"
    ec=$?
    set -e
    if [[ $ec -eq 0 && "$code" == "200" ]]; then
      ready_ok=1
      break
    fi
    sleep 2
  done
  if [[ $ready_ok -ne 1 ]]; then
    err "stretch --readyz failed: /readyz did not return 200"
    docker logs "$CONTAINER_ID" >&2 || true
    exit 1
  fi
  err "/readyz returned 200"
fi

if [[ $CHECK_BUILD_SHA -eq 1 ]]; then
  HEALTH_URL="http://127.0.0.1:${MAPPED_PORT}/api/health"
  err "stretch: checking build_sha via ${HEALTH_URL}"
  set +e
  health_body="$(curl -fsS --connect-timeout 2 --max-time 10 \
    -H "Authorization: Bearer ${CONTROL_TOKEN}" \
    "$HEALTH_URL" 2>/dev/null)"
  health_ec=$?
  set -e
  if [[ $health_ec -ne 0 || -z "$health_body" ]]; then
    err "stretch --check-build-sha failed: could not GET /api/health with control token"
    docker logs "$CONTAINER_ID" >&2 || true
    exit 1
  fi
  reported_sha=""
  if command -v python3 >/dev/null 2>&1; then
    reported_sha="$(printf '%s' "$health_body" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("build_sha",""))')"
  elif command -v jq >/dev/null 2>&1; then
    reported_sha="$(printf '%s' "$health_body" | jq -r '.build_sha // empty')"
  else
    err "stretch --check-build-sha requires python3 or jq to parse /api/health"
    exit 1
  fi
  if [[ "$reported_sha" != "$BUILD_SHA" ]]; then
    err "stretch --check-build-sha failed: build_sha='${reported_sha}' expected='${BUILD_SHA}'"
    exit 1
  fi
  err "build_sha matches ${BUILD_SHA}"
fi

err "OK — image boots and /livez is live"

err "starting a second container with generation on, the compose unauthenticated-bind default, and no preset control token"
MINT_VOLUME="stageflow-smoke-mint-$(date +%s)-$$"
docker volume create "$MINT_VOLUME" >/dev/null
MINT_ID="$(
  docker run -d \
    --name "stageflow-smoke-mint-$$" \
    -e STAGEFLOW_HOME=/data \
    -e STAGEFLOW_CREDENTIAL_HOME=/data \
    -e TMPDIR=/tmp/stageflow \
    -e SQLITE_TMPDIR=/data/tmp \
    -e STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1 \
    -e STAGEFLOW_REQUIRE_CONTROL_TOKEN=1 \
    -v "${MINT_VOLUME}:/data" \
    -p "0:3847" \
    "$IMAGE"
)"
MINT_PORT="$(
  docker port "$MINT_ID" 3847/tcp \
    | head -n 1 \
    | sed -E 's/.*:([0-9]+)$/\1/'
)"
# /livez answers before the API is up, so wait for /readyz before calling /api.
MINT_READYZ="http://127.0.0.1:${MINT_PORT}/readyz"
mint_deadline=$((SECONDS + TIMEOUT_SECS))
mint_ok=0
while (( SECONDS < mint_deadline )); do
  set +e
  mint_http="$(curl -fsS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 5 "$MINT_READYZ" 2>/dev/null)"
  mint_ec=$?
  set -e
  if [[ $mint_ec -eq 0 && "$mint_http" == "200" ]]; then
    mint_ok=1
    break
  fi
  sleep 2
done
if [[ $mint_ok -ne 1 ]]; then
  err "timed out waiting for minted-token /readyz"
  docker logs "$MINT_ID" >&2 || true
  exit 1
fi
set +e
minted="$(docker exec "$MINT_ID" cat /data/control-token)"
exec_ec=$?
set -e
if [[ $exec_ec -ne 0 || -z "$minted" ]]; then
  err "docker exec cat /data/control-token failed (exit ${exec_ec})"
  docker logs "$MINT_ID" >&2 || true
  exit 1
fi
minted="${minted//$'\r'/}"
minted="${minted//$'\n'/}"
mint_logs="$(docker logs "$MINT_ID" 2>&1 || true)"
if [[ "$mint_logs" != *"Control token: ${minted}"* ]]; then
  err "container logs did not print the minted control token"
  printf '%s\n' "$mint_logs" | sed -E 's/[0-9a-f]{64}/<token>/g' >&2
  exit 1
fi
set +e
mint_health="$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 10 \
  -H "Authorization: Bearer ${minted}" \
  "http://127.0.0.1:${MINT_PORT}/api/health")"
set -e
if [[ "$mint_health" != "200" ]]; then
  err "GET /api/health with the minted token returned ${mint_health:-no response}"
  docker logs "$MINT_ID" 2>&1 | sed -E 's/[0-9a-f]{64}/<token>/g' >&2 || true
  exit 1
fi
err "minted control token is in the logs and authenticates"

set +e
mint_anon="$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 10 \
  "http://127.0.0.1:${MINT_PORT}/api/health")"
set -e
if [[ "$mint_anon" != "401" ]]; then
  err "GET /api/health with no token returned ${mint_anon:-no response}, expected 401 when the control token is on"
  exit 1
fi

err "starting a third container with the compose defaults: no control token, unauthenticated bind opted in"
OPEN_VOLUME="stageflow-smoke-open-$(date +%s)-$$"
docker volume create "$OPEN_VOLUME" >/dev/null
OPEN_ID="$(
  docker run -d \
    --name "stageflow-smoke-open-$$" \
    -e STAGEFLOW_HOME=/data \
    -e STAGEFLOW_CREDENTIAL_HOME=/data \
    -e TMPDIR=/tmp/stageflow \
    -e SQLITE_TMPDIR=/data/tmp \
    -e STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND=1 \
    -e STAGEFLOW_REQUIRE_CONTROL_TOKEN=0 \
    -v "${OPEN_VOLUME}:/data" \
    -p "127.0.0.1:0:3847" \
    "$IMAGE"
)"
OPEN_PORT="$(
  docker port "$OPEN_ID" 3847/tcp \
    | head -n 1 \
    | sed -E 's/.*:([0-9]+)$/\1/'
)"
OPEN_READYZ="http://127.0.0.1:${OPEN_PORT}/readyz"
open_deadline=$((SECONDS + TIMEOUT_SECS))
open_ok=0
while (( SECONDS < open_deadline )); do
  set +e
  open_http="$(curl -fsS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 5 "$OPEN_READYZ" 2>/dev/null)"
  open_ec=$?
  set -e
  if [[ $open_ec -eq 0 && "$open_http" == "200" ]]; then
    open_ok=1
    break
  fi
  sleep 2
done
if [[ $open_ok -ne 1 ]]; then
  err "timed out waiting for default-mode /readyz"
  docker logs "$OPEN_ID" >&2 || true
  exit 1
fi
set +e
open_health="$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 10 \
  "http://127.0.0.1:${OPEN_PORT}/api/health")"
docker exec "$OPEN_ID" test -e /data/control-token
token_file_ec=$?
set -e
if [[ "$open_health" != "200" ]]; then
  err "GET /api/health with no token returned ${open_health:-no response}, expected 200 in default mode"
  docker logs "$OPEN_ID" >&2 || true
  exit 1
fi
if [[ $token_file_ec -eq 0 ]]; then
  err "/data/control-token exists in default mode, expected no token file"
  exit 1
fi
if docker logs "$OPEN_ID" 2>&1 | grep -q "Control token:"; then
  err "container logs printed a control token in default mode"
  exit 1
fi
err "default mode runs with no control token"

exit 0
