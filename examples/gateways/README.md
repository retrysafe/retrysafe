# Gateway examples

Three examples that put RetrySafe's runtime in front of a server behind an MCP gateway. Each one runs a stand-in agent, a gateway and the example server, loses a reply on purpose, and ends by asking the fake provider how many emails it really sent. It passes only if the answer is one.

| Gateway | Run it | Guide |
|---|---|---|
| Docker MCP Gateway | `sh examples/gateways/docker/run.sh` | [docs/gateways/docker.md](../../docs/gateways/docker.md) |
| Obot | `sh examples/gateways/obot/run.sh` | [docs/gateways/obot.md](../../docs/gateways/obot.md) |
| Microsoft MCP gateway | `sh examples/gateways/microsoft/run.sh` | [docs/gateways/microsoft.md](../../docs/gateways/microsoft.md) |

Each script takes `RS_MODE=recover` (default) or `RS_MODE=block`. In recover mode RetrySafe sends the lost request again with the same key and the agent gets the first result. In block mode RetrySafe stops and says the email may or may not have happened. One email is sent either way.

You need Docker, Node 22 and, once, `pnpm install && pnpm build` from the repository root. The first run of each pulls the gateway's own image and builds the example server image. Every script removes the containers, networks and volumes it makes; `RS_REMOVE_IMAGES=1` removes the images too.

## What is in `common/`

- `Dockerfile`, `build-image.sh`: the example server image. RetrySafe's runtime in front of the repository's fake MCP server (`@retrysafe/tester`). The image is built from your build of this repository, because RetrySafe is not on npm yet.
- `serve.sh`: the image's start script. `stdio` mode for the Docker gateway, `http` mode (behind a small web bridge) for Obot and the Microsoft gateway.
- `fake-server.json`: the fake server's settings. Its first `send_email` is committed and then its reply is dropped.
- `http-bridge.mjs`: turns web requests into lines for a program that speaks over standard input and output, and back.
- `agent.mjs`: the stand-in agent.
- `lib.sh`: the run scripts' shared pieces.

The test that runs all three is `tests/acceptance/gateway-examples.test.ts`. It is skipped unless `RETRYSAFE_GATEWAYS` is set.
