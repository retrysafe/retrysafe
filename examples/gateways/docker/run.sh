#!/bin/sh
# Runs the Docker MCP Gateway example: an agent, the gateway, and the example server with the
# RetrySafe runtime in front of it. The first reply is lost on purpose. The run passes when the
# fake provider has sent exactly one email.
#
#   sh examples/gateways/docker/run.sh
#
# Needs Docker, `pnpm install && pnpm build` once (to build the example image), and the network the
# first time (to pull the gateway image and build the example image). Set RS_REMOVE_IMAGES=1 to
# delete the gateway image and the example image when the run ends.
#
# RS_MODE=recover (default): RetrySafe knows how the server takes its key, so it sends the lost
#   request again with the same key and the agent gets the first result.
# RS_MODE=block: RetrySafe is given no profile, so it stops the action and says it may or may not
#   have happened. The agent's second ask is stopped. Either way the email is sent once.
#
# What it makes, all removed at the end: one network with no way out, one volume, the gateway
# container, and the server container the gateway starts. It does not touch anything else.
set -eu

here="$(cd "$(dirname "${0}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
# shellcheck source=../common/lib.sh
. "$here/../common/lib.sh"

# The Docker MCP Gateway's own image, from the project's releases (docker/mcp-gateway on Docker Hub).
GATEWAY_IMAGE="${RS_DOCKER_GATEWAY_IMAGE:-docker/mcp-gateway:v0.44.1}"
tag="$$"
net="rs-gw-docker-net-$tag"
vol="rs-gw-docker-data-$tag"
gw="rs-gw-docker-$tag"

# --gateway: the part the agent starts. It is what an MCP client's config would hold
# ("command": "docker", "args": ["run", "-i", ...]). The agent talks to it over stdin and stdout.
if [ "${1:-}" = "--gateway" ]; then
  stage="$(mktemp -d "${TMPDIR:-/tmp}/rs-gw-docker.XXXXXX")"
  trap 'rm -rf "$stage"' EXIT
  # The gateway reads catalogs from ~/.docker/mcp/catalogs inside its container. Copy the catalog
  # in with docker cp, which works the same on every Docker host (no bind mount needed).
  mkdir -p "$stage/home/gw/.docker/mcp/catalogs"
  sed -e "s|retrysafe-gateway-docker-data|${2}|" -e "s|value: recover|value: ${RS_MODE:-recover}|" "$here/catalog.yaml" \
    >"$stage/home/gw/.docker/mcp/catalogs/retrysafe.yaml"
  docker create -i --name "${3}" --network "${4}" \
    -v /var/run/docker.sock:/var/run/docker.sock -e HOME=/home/gw \
    "$GATEWAY_IMAGE" --catalog=retrysafe.yaml --servers=retrysafe-email --long-lived \
    --secrets=none >/dev/null
  tar -cf - -C "$stage" home | docker cp - "${3}:/"
  # The gateway's own log goes to a file so that stdout carries only the protocol.
  docker start -ai "${3}" 2>"${RS_GATEWAY_LOG:-/dev/null}"
  exit $?
fi

cleanup() {
  # The gateway starts the server container and removes it when the gateway stops; this makes sure.
  ids="$(docker ps -aq --filter "volume=$vol" 2>/dev/null || true)"
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker rm -f $ids >/dev/null 2>&1 || true
  docker rm -f "$gw" >/dev/null 2>&1 || true
  docker volume rm "$vol" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  if [ "${RS_REMOVE_IMAGES:-0}" = "1" ]; then
    docker rmi "$GATEWAY_IMAGE" "$RS_IMAGE" >/dev/null 2>&1 || true
  fi
  return 0
}
trap cleanup EXIT INT TERM

rs_need_docker
rs_ensure_image
docker image inspect "$GATEWAY_IMAGE" >/dev/null 2>&1 || {
  rs_say "Pulling $GATEWAY_IMAGE"
  docker pull --quiet "$GATEWAY_IMAGE" >/dev/null
}
rs_need_agent_sdk

# A network with no way out. The gateway needs only the Docker socket; the server it starts is
# given no network at all.
docker network create --internal "$net" >/dev/null
docker volume create "$vol" >/dev/null

log="$(mktemp "${TMPDIR:-/tmp}/rs-gw-docker-log.XXXXXX")"
export RS_GATEWAY_LOG="$log"
rs_say "Agent -> Docker MCP Gateway ($GATEWAY_IMAGE) -> RetrySafe runtime -> example email server"
status=0
node "$here/../common/agent.mjs" --stdio -- sh "$here/run.sh" --gateway "$vol" "$gw" "$net" || status=$?
if [ "$status" -ne 0 ]; then
  rs_say "The agent failed (exit $status). The gateway's log is in $log"
  exit "$status"
fi
# Stop the gateway first, so the server is shut down cleanly and everything is on the volume.
docker rm -f "$gw" >/dev/null 2>&1 || true
rm -f "$log"
rs_report "$(rs_data_file "$vol" provider.jsonl)" "$(rs_data_file "$vol" calls.jsonl)"
