#!/bin/sh
# Starts the example server with the RetrySafe runtime in front of it.
#
#   serve.sh stdio   the runtime speaks MCP on stdin and stdout (Docker MCP Gateway)
#   serve.sh http    the same, behind a small web bridge on port $PORT (default 8080) at /mcp
#                    (Obot's containerized servers, the Microsoft MCP gateway)
#
# The server wrapped here is the repo's fake MCP server. It "sends an email" by writing a line to
# /data/provider.jsonl, and it loses the reply to its first send_email call on purpose. In your
# own setup, replace everything after the last "--" with the command that starts your server.
set -eu

PROFILE=/opt/retrysafe/node_modules/@retrysafe/profiles/profiles/resend/emails.send.yaml

# The first argument picks the transport. A platform that can only set environment variables (the
# Microsoft MCP gateway) uses RETRYSAFE_TRANSPORT instead. The default is stdio.
mode="${1:-${RETRYSAFE_TRANSPORT:-stdio}}"

# RETRYSAFE_MODE decides what the runtime does with a reply that is lost:
#   recover (default)  it is told how this server takes its key (the Effect Profile for sending an
#                      email, and carrier=meta: the server reads _meta.idempotencyKey), so it sends
#                      the same request again with the same key, and the provider answers with the
#                      first result.
#   block              it is given no profile, so it cannot know the key is safe to reuse. It stops
#                      the action and tells the agent it may or may not have happened.
# Either way the email is sent once.
case "${RETRYSAFE_MODE:-recover}" in
  recover) set -- --profile "send_email=${PROFILE}:carrier=meta" ;;
  block) set -- ;;
  *)
    echo "serve.sh: RETRYSAFE_MODE must be recover or block" >&2
    exit 64
    ;;
esac

# The runtime. Everything after the last "--" is the server.
set -- retrysafe run \
  --ledger /data/ledger.db \
  --server-id gateway-example \
  --call-timeout-ms "${CALL_TIMEOUT_MS:-2000}" \
  "$@" \
  -- retrysafe-fake-server --config /opt/retrysafe/fake-server.json

case "$mode" in
  stdio)
    exec "$@"
    ;;
  http)
    exec node /opt/retrysafe/http-bridge.mjs --port "${PORT:-8080}" --path /mcp -- "$@"
    ;;
  *)
    echo "serve.sh: unknown mode '$mode' (use stdio or http)" >&2
    exit 64
    ;;
esac
