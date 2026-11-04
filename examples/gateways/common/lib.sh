#!/bin/sh
# Shared pieces for the gateway example run scripts. Source it; do not run it.
#
# Every run makes its own container, network and volume names (they end in the shell's process
# number), and removes only those on the way out. Nothing it makes is left behind, and nothing it
# did not make is touched.

# The example server image (built by build-image.sh) and where the common files are.
RS_IMAGE="${RS_EXAMPLE_IMAGE:-retrysafe-gateway-example:local}"
RS_COMMON="$(cd "$(dirname "${0}")/../common" && pwd)"

rs_say() {
  printf '%s\n' "$*"
}

rs_fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

rs_need_docker() {
  docker version >/dev/null 2>&1 || rs_fail "Docker is not running."
}

# Builds the example image unless it is already there (set RS_SKIP_BUILD=1 to never build).
rs_ensure_image() {
  if docker image inspect "$RS_IMAGE" >/dev/null 2>&1; then
    return 0
  fi
  [ "${RS_SKIP_BUILD:-0}" = "1" ] && rs_fail "the image $RS_IMAGE is missing and RS_SKIP_BUILD is set"
  rs_say "Building the example image (needs pnpm build to have been run, and the network)."
  sh "$RS_COMMON/build-image.sh" >/dev/null
}

rs_need_agent_sdk() {
  repo="$(cd "$RS_COMMON/../../.." && pwd)"
  [ -f "$repo/node_modules/@modelcontextprotocol/sdk/package.json" ] ||
    rs_fail "run pnpm install first: the agent uses the MCP SDK from this repository."
}

# rs_data_file <volume> <file>: print a file from the example's data volume.
rs_data_file() {
  docker run --rm --network none -v "${1}:/data:ro" --entrypoint cat "$RS_IMAGE" "/data/${2}" 2>/dev/null || true
}

# rs_count_lines <text>: how many non-empty lines.
rs_count_lines() {
  printf '%s' "${1}" | grep -c . || true
}

# rs_report <provider-file-text> <call-log-text>: print the numbers the example is about and
# return 0 only when exactly one email was sent. The fake provider writes one line per email it
# really sent; the server writes one line per request that reached it.
rs_report() {
  effects="$(rs_count_lines "${1}")"
  calls="$(rs_count_lines "${2}")"
  rs_say ""
  rs_say "The fake provider's own count:"
  rs_say "  emails really sent:                   $effects"
  rs_say "  requests that reached the server:     $calls"
  rs_say "EFFECTS $effects"
  rs_say "SERVER_CALLS $calls"
  if [ "$effects" = "1" ]; then
    rs_say "OK: one email was sent, although the first reply was lost and the agent asked twice."
    return 0
  fi
  rs_say "FAILED: expected exactly one email, found $effects."
  return 1
}
