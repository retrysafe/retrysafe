#!/bin/sh
# Runs the Microsoft MCP gateway example: an agent, the gateway on a throwaway Kubernetes cluster,
# and the example server (with the RetrySafe runtime in front of it) as one of the gateway's
# adapters. The first reply is lost on purpose. The run passes when the fake provider has sent
# exactly one email.
#
#   sh examples/gateways/microsoft/run.sh
#
# The gateway needs Kubernetes, so this starts one inside Docker (k3s, from Rancher's official
# image). That needs a privileged container, which is why this is a throwaway test setup and not a
# way to run anything for real. Needs Docker, curl, `pnpm install && pnpm build` once, and the
# network (to pull the images). Set RS_REMOVE_IMAGES=1 to delete the images when the run ends.
#
# The gateway's published image is built for x86 processors only. On an Arm machine Docker runs it
# through emulation, which works but is slower.
#
# RS_MODE=recover (default) or block: see ../docker/run.sh.
#
# What it makes, all removed at the end: one network, one cluster container (with its volumes), and
# one registry container. It does not touch anything else.
set -eu

here="$(cd "$(dirname "${0}")" && pwd)"
# shellcheck source=../common/lib.sh
. "$here/../common/lib.sh"

K3S_IMAGE="${RS_K3S_IMAGE:-rancher/k3s:v1.37.1-k3s1}"
# Microsoft's published gateway image (ghcr.io/microsoft/mcp-gateway). The project publishes only
# "latest"; the digest this was last tested with is in docs/gateways/microsoft.md.
GATEWAY_IMAGE="${RS_MS_GATEWAY_IMAGE:-ghcr.io/microsoft/mcp-gateway:latest}"
REDIS_IMAGE="redis:7-alpine"
REGISTRY_IMAGE="registry:2.8"
mode="${RS_MODE:-recover}"
tag="$$"
k3s="rs-gw-ms-k3s-$tag"
registry="rs-gw-ms-registry-$tag"

cleanup() {
  docker rm -fv "$registry" >/dev/null 2>&1 || true
  docker rm -fv "$k3s" >/dev/null 2>&1 || true
  if [ "${RS_REMOVE_IMAGES:-0}" = "1" ]; then
    docker rmi "$GATEWAY_IMAGE" "$K3S_IMAGE" "$REDIS_IMAGE" "$REGISTRY_IMAGE" "$RS_IMAGE" >/dev/null 2>&1 || true
  fi
  return 0
}
trap cleanup EXIT INT TERM

command -v curl >/dev/null 2>&1 || rs_fail "curl is needed."
rs_need_docker
rs_ensure_image
for image in "$K3S_IMAGE" "$GATEWAY_IMAGE" "$REDIS_IMAGE" "$REGISTRY_IMAGE"; do
  docker image inspect "$image" >/dev/null 2>&1 || {
    rs_say "Pulling $image"
    docker pull --quiet "$image" >/dev/null
  }
done

k() { docker exec -i "$k3s" kubectl "$@"; }

rs_say "Starting a throwaway Kubernetes cluster (k3s)"
# Two ports are published on this machine only: 5000 (the registry the gateway pulls servers from)
# and 30800 (the gateway). The cluster is privileged so that it can run containers of its own.
docker run -d --name "$k3s" --privileged --tmpfs /run --tmpfs /var/run \
  -p 127.0.0.1::5000 -p 127.0.0.1::30800 \
  "$K3S_IMAGE" server --disable traefik --disable metrics-server --disable servicelb \
  --write-kubeconfig-mode 644 >/dev/null
tries=0
until k get nodes 2>/dev/null | grep -q " Ready"; do
  tries=$((tries + 1))
  [ "$tries" -le 90 ] || rs_fail "the cluster did not start. Look at: docker logs $k3s"
  sleep 2
done

# A registry that shares the cluster's network, so that "localhost:5000" inside the cluster is it.
docker run -d --name "$registry" --network "container:$k3s" "$REGISTRY_IMAGE" >/dev/null
reg_port="$(docker port "$k3s" 5000/tcp | head -n 1 | sed 's/.*://')"
gw_port="$(docker port "$k3s" 30800/tcp | head -n 1 | sed 's/.*://')"
tries=0
until curl -sf "http://127.0.0.1:$reg_port/v2/" >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -le 30 ] || rs_fail "the registry did not start."
  sleep 1
done

# The example server image goes to that registry. The gateway starts servers from it, as
# localhost:5000/<imageName>:<imageVersion>.
docker tag "$RS_IMAGE" "127.0.0.1:$reg_port/retrysafe-gateway-example:1.0.0"
docker push "127.0.0.1:$reg_port/retrysafe-gateway-example:1.0.0" >/dev/null
docker rmi "127.0.0.1:$reg_port/retrysafe-gateway-example:1.0.0" >/dev/null 2>&1 || true

# The gateway's own image is built for x86 only, so it is loaded into the cluster directly.
docker save "$GATEWAY_IMAGE" | docker exec -i "$k3s" ctr images import --all-platforms - >/dev/null

k apply -f - <"$here/gateway.yml" >/dev/null
rs_say "Waiting for the gateway to start"
k -n adapter rollout status deployment/redis --timeout=240s >/dev/null || rs_fail "Redis did not start."
k -n adapter rollout status deployment/mcpgateway --timeout=240s >/dev/null ||
  rs_fail "the gateway did not start."
base="http://127.0.0.1:$gw_port"
tries=0
until curl -s -o /dev/null "$base/adapters" 2>/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -le 60 ] || rs_fail "the gateway does not answer."
  sleep 2
done

# Register the example server as an adapter. The gateway runs it as a pod and reaches it on port
# 8000. RETRYSAFE_TRANSPORT=http makes the image start its web bridge instead of reading stdin.
curl -sf -X POST "$base/adapters" -H 'Content-Type: application/json' -d "{
  \"name\": \"email-retrysafe\",
  \"imageName\": \"retrysafe-gateway-example\",
  \"imageVersion\": \"1.0.0\",
  \"description\": \"An email server behind RetrySafe\",
  \"environmentVariables\": {\"PORT\": \"8000\", \"RETRYSAFE_TRANSPORT\": \"http\", \"RETRYSAFE_MODE\": \"$mode\"}
}" >/dev/null || rs_fail "the gateway refused the adapter."
tries=0
until curl -s "$base/adapters/email-retrysafe/status" | grep -q '"readyReplicas":1'; do
  tries=$((tries + 1))
  [ "$tries" -le 90 ] || rs_fail "the adapter did not become ready. Look at: docker exec $k3s kubectl -n adapter logs email-retrysafe-0"
  sleep 2
done

rs_say "Agent -> Microsoft MCP gateway -> RetrySafe runtime -> example email server"
status=0
node "$here/../common/agent.mjs" --modern --url "$base/adapters/email-retrysafe/mcp" || status=$?
[ "$status" -eq 0 ] || {
  rs_say "The agent failed (exit $status)."
  exit "$status"
}

provider="$(k -n adapter exec email-retrysafe-0 -- cat /data/provider.jsonl 2>/dev/null || true)"
calls="$(k -n adapter exec email-retrysafe-0 -- cat /data/calls.jsonl 2>/dev/null || true)"
rs_report "$provider" "$calls"
