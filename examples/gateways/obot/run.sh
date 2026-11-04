#!/bin/sh
# Runs the Obot example: an agent, Obot (a vMCP in front of a hosted server), and the example
# server with the RetrySafe runtime in front of it. The first reply is lost on purpose. The run
# passes when the fake provider has sent exactly one email.
#
#   sh examples/gateways/obot/run.sh
#
# Needs Docker, curl, `pnpm install && pnpm build` once (to build the example image), and the
# network (to pull Obot's image, and because Obot reads its server catalog from the internet when
# it starts). Set RS_REMOVE_IMAGES=1 to delete Obot's image and the example image when the run ends.
#
# RS_MODE=recover (default) or block: see ../docker/run.sh.
#
# What it makes, all removed at the end: one network, one volume, Obot's container, and the
# container Obot starts for the server. It does not touch anything else. Obot is started in its
# Docker mode, which hands it the Docker socket: that is for evaluation only (see Obot's docs).
set -eu

here="$(cd "$(dirname "${0}")" && pwd)"
# shellcheck source=../common/lib.sh
. "$here/../common/lib.sh"

# Obot's own image, from the project's releases (ghcr.io/obot-platform/obot).
OBOT_IMAGE="${RS_OBOT_IMAGE:-ghcr.io/obot-platform/obot:v0.27.0}"
mode="${RS_MODE:-recover}"
tag="$$"
net="rs-gw-obot-net-$tag"
vol="rs-gw-obot-data-$tag"
obot="rs-gw-obot-$tag"
# A throwaway token for this one run, used to sign in as Obot's bootstrap owner. It is not kept.
token="rs$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"

cleanup() {
  # The server container Obot started sits on the same network. Remove it with its volumes.
  ids="$(docker ps -aq --filter "network=$net" 2>/dev/null || true)"
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker rm -fv $ids >/dev/null 2>&1 || true
  docker rm -fv "$obot" >/dev/null 2>&1 || true
  docker volume rm "$vol" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  if [ "${RS_REMOVE_IMAGES:-0}" = "1" ]; then
    docker rmi "$OBOT_IMAGE" "$RS_IMAGE" >/dev/null 2>&1 || true
  fi
  return 0
}
trap cleanup EXIT INT TERM

command -v curl >/dev/null 2>&1 || rs_fail "curl is needed."
rs_need_docker
rs_ensure_image
rs_need_agent_sdk
docker image inspect "$OBOT_IMAGE" >/dev/null 2>&1 || {
  rs_say "Pulling $OBOT_IMAGE (about 1.3 GB the first time)"
  docker pull --quiet "$OBOT_IMAGE" >/dev/null
}

docker network create "$net" >/dev/null
docker volume create "$vol" >/dev/null
# Obot's Docker mode: the Docker socket lets Obot start the server as a sibling container, on the
# same network as Obot itself. The port is published on this machine only, on a free port.
docker run -d --name "$obot" --network "$net" \
  -v "$vol:/data" -v /var/run/docker.sock:/var/run/docker.sock \
  -p 127.0.0.1::8080 \
  -e OBOT_SERVER_ENABLE_AUTHENTICATION=true -e "OBOT_BOOTSTRAP_TOKEN=$token" \
  "$OBOT_IMAGE" >/dev/null
port="$(docker port "$obot" 8080/tcp | head -n 1 | sed 's/.*://')"
base="http://127.0.0.1:$port"

api() { # api <method> <path> [json body]
  if [ $# -ge 3 ]; then
    curl -sf -X "${1}" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
      "$base${2}" -d "${3}"
  else
    curl -sf -X "${1}" -H "Authorization: Bearer $token" "$base${2}"
  fi
}

rs_say "Waiting for Obot to start (this takes about a minute, sometimes several)"
tries=0
until api GET /api/me >/dev/null 2>&1; do
  tries=$((tries + 1))
  # On a first start, Obot's built-in database sometimes restarts while Obot connects, and Obot
  # gives up. Its data is already set up by then, so one restart is enough.
  if [ "$tries" -eq 90 ]; then
    rs_say "Obot is not up after three minutes; restarting it once"
    docker restart "$obot" >/dev/null
  fi
  if [ "$tries" -gt 240 ]; then
    docker logs --tail 30 "$obot" >&2 2>&1 || true
    rs_fail "Obot did not start in eight minutes. Its last log lines are above."
  fi
  sleep 2
done

# 1. A catalog entry: a hosted server that Obot runs from an image and reaches over Streamable HTTP.
#    The image's command starts the RetrySafe runtime in front of the server (see ../common).
config='[]'
if [ "$mode" != "recover" ]; then
  config="[{\"name\":\"Mode\",\"description\":\"What RetrySafe does with a lost reply\",\"key\":\"RETRYSAFE_MODE\",\"value\":\"$mode\",\"static\":true,\"sensitive\":false,\"required\":false,\"usage\":\"env\"}]"
fi
entry="$(api POST /api/mcp-catalogs/default/entries "{
  \"name\": \"Email server behind RetrySafe\",
  \"shortDescription\": \"A fake email server with the RetrySafe runtime in front of it.\",
  \"description\": \"A fake email server with the RetrySafe runtime in front of it. It loses the reply to its first send on purpose.\",
  \"icon\": \"\",
  \"runtime\": \"containerized\",
  \"containerizedConfig\": {\"image\": \"$RS_IMAGE\", \"args\": [\"http\"], \"port\": 8080, \"path\": \"/mcp\", \"healthzPath\": \"/healthz\"},
  \"config\": $config
}")" || rs_fail "Obot refused the catalog entry."
entry_id="$(printf '%s' "$entry" | sed -n 's/^{"id":"\([^"]*\)".*/\1/p')"
[ -n "$entry_id" ] || rs_fail "no entry id in: $entry"

# 2. A virtual MCP (vMCP) with that entry as its one component: the single address an agent uses.
vmcp="$(api POST /api/vmcps "{
  \"displayName\": \"Email behind RetrySafe\",
  \"components\": [{\"name\": \"email\", \"mcpCatalogID\": \"default\", \"mcpServerCatalogEntryID\": \"$entry_id\"}]
}")" || rs_fail "Obot refused the vMCP."
vmcp_id="$(printf '%s' "$vmcp" | sed -n 's/^{"id":"\([^"]*\)".*/\1/p')"
[ -n "$vmcp_id" ] || rs_fail "no vMCP id in: $vmcp"

# 3. Start it, and wait until Obot can list the server's tools through it.
api POST "/api/vmcps/$vmcp_id/launch" >/dev/null || rs_fail "Obot could not start the vMCP."
tries=0
until api GET "/api/vmcps/$vmcp_id/tools" 2>/dev/null | grep -q send_email; do
  tries=$((tries + 1))
  [ "$tries" -le 60 ] || rs_fail "the server did not come up. Look at: docker logs $obot"
  sleep 2
done

rs_say "Agent -> Obot ($OBOT_IMAGE) -> RetrySafe runtime -> example email server"
status=0
node "$here/../common/agent.mjs" --url "$base/mcp-connect/$vmcp_id" \
  --header "Authorization: Bearer $token" || status=$?
[ "$status" -eq 0 ] || {
  rs_say "The agent failed (exit $status)."
  exit "$status"
}

# The fake provider's files are inside the server container Obot started.
server="$(docker ps -q --filter "network=$net" --filter "ancestor=$RS_IMAGE" | head -n 1)"
[ -n "$server" ] || rs_fail "could not find the server container."
provider="$(docker exec "$server" cat /data/provider.jsonl 2>/dev/null || true)"
calls="$(docker exec "$server" cat /data/calls.jsonl 2>/dev/null || true)"
rs_report "$provider" "$calls"
