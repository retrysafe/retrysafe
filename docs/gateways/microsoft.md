# RetrySafe behind Microsoft's MCP gateway

[Microsoft's MCP gateway](https://github.com/microsoft/mcp-gateway) runs MCP servers on Kubernetes and routes each request to a ready copy of the server. This guide puts RetrySafe's runtime in front of a server that does something real (sends an email, takes a payment), so that a lost reply does not turn into a second email.

Tested with the gateway image `ghcr.io/microsoft/mcp-gateway:latest` as it was on 20 October 2026 (digest `sha256:1716312fb38c7d371d17cca610c34f9bb1978554bdc4d81ad81d4fdbd29f9c78`) and RetrySafe built from this repository. The project publishes only `latest`, so record the digest you test. What was and was not tested is listed at the end.

## What you get

The agent asks for an email to be sent. The email goes out, but the reply is lost on the way back. Without RetrySafe the agent asks again and the customer gets two emails.

With RetrySafe in front of the server, the request was written down before it went out. When the reply does not come, RetrySafe does one of two things:

- **Recover.** If it has been told how your server takes its idempotency key, it sends the same request again with the same key. The provider recognises the key, does nothing new, and returns the first result. The agent gets the real answer and one email was sent.
- **Stop.** If it has not been told, it does not guess. It tells the agent the email may or may not have gone out, and refuses to send it again until someone has checked with the provider.

Either way the agent's own second try, with the same operation ID, sends nothing.

```
agent  ->  Microsoft MCP gateway  ->  pod: RetrySafe runtime  ->  your server  ->  provider
```

## How a server gets into this gateway

You register an **adapter**: a name, an image and a version. The gateway starts the image as a Kubernetes pod and sends it MCP requests over HTTP on port 8000. The image is pulled as `<registry>/<imageName>:<imageVersion>` from the registry set in the gateway's `ContainerRegistrySettings:Endpoint` (`localhost:5000` by default), and always pulled again on start.

```
POST /adapters
{
  "name": "email-retrysafe",
  "imageName": "my-server-with-retrysafe",
  "imageVersion": "1.0.0",
  "description": "An email server behind RetrySafe",
  "environmentVariables": { "PORT": "8000" }
}
```

Agents then use `POST /adapters/email-retrysafe/mcp`.

The image has to answer on port 8000, so RetrySafe's runtime (which uses standard input and output) needs a small web bridge in front of it. The example image has one, `examples/gateways/common/http-bridge.mjs`: about 100 lines, no dependencies, one line for the runtime for each web request, and the reply back, nothing added. (The project's own sample, `sample-servers/mcp-proxy`, does the same job for any command through `MCP_COMMAND` and `MCP_ARGS`. You can build it into an image that also holds RetrySafe and set `MCP_COMMAND=retrysafe`. That route was not run.)

```dockerfile
FROM node:22-slim
# RetrySafe is not on npm yet. Until it is, install it from a build of this repository,
# as examples/gateways/common/Dockerfile does. After the release:
RUN npm install -g @retrysafe/cli
COPY ./my-server /app
COPY http-bridge.mjs /opt/http-bridge.mjs
RUN mkdir -p /data && chmod 1777 /data
USER node
ENTRYPOINT ["node", "/opt/http-bridge.mjs", "--port", "8000", "--path", "/mcp", "--", \
  "retrysafe", "run", "--ledger", "/data/ledger.db", "--server-id", "my-server", "--"]
CMD ["node", "/app/server.js"]
```

What the gateway does to the pod matters for this image. It runs as user 1100 with every Linux capability dropped, with 512 MiB of memory, and with no volume. So `/data` must be writable by any user (the `chmod 1777` above), and RetrySafe's record lives in the pod's own disk.

## Choose what happens to a lost reply

This is set by one flag on `retrysafe run`.

- **No profile (stop).** `retrysafe run -- <your server>`.
- **Profile with `carrier=meta` (recover).** `retrysafe run --profile send_email=<profile.yaml>:carrier=meta -- <your server>`. The profile is an Effect Profile that says how long the provider remembers a key. `carrier=meta` says your server reads the key from `_meta.idempotencyKey`. **Only use it if your server really does.** If it does not, sending again can do the action twice.

The example image reads `RETRYSAFE_MODE` (`recover` or `block`) and `RETRYSAFE_TRANSPORT` (`http` here), which are set as the adapter's `environmentVariables`.

## What the agent has to do

This gateway speaks only MCP `2026-07-28`: there is no handshake, and every request carries the protocol version and the client's capabilities in `params._meta`, with the headers `MCP-Protocol-Version`, `Mcp-Method` and, for `tools/call`, `Mcp-Name`. Use a client that supports it. (The SDK version this repository uses for the other two examples does not, so the stand-in agent for this one sends the requests itself.) The gateway's own page on this, `docs/mcp-2026-07-28.md` in its repository, has the details. In production the gateway also needs an Entra bearer token on every request, over HTTPS. None of that changes how RetrySafe works.

To be protected against its own repeats, the agent sends the same operation ID every time it asks for the same action, in `params._meta` under `com.retrysafe/operation`. An agent that sends no ID is still protected against a lost reply, but a second request that looks the same is treated as a new action.

## Run the example

The gateway needs Kubernetes. The example starts a throwaway cluster inside Docker (k3s, from Rancher's official image), which needs a privileged container, so it is a test setup, not a way to run anything for real.

```sh
pnpm install && pnpm build          # once, from the repository root
sh examples/gateways/microsoft/run.sh                 # recover
RS_MODE=block sh examples/gateways/microsoft/run.sh   # stop
```

It starts the cluster and a small registry inside it, pushes the example server image to the registry, loads the gateway image, applies `examples/gateways/microsoft/gateway.yml` (the project's own local deployment file, cut down to the gateway and its Redis store), registers the adapter, runs a stand-in agent that sends one email and asks again with the same ID, and asks the fake provider how many emails it really sent. It ends with `OK` only if the answer is exactly one. It removes the containers and volumes it made; set `RS_REMOVE_IMAGES=1` to remove the images too. A test runs both modes: `RETRYSAFE_GATEWAYS=microsoft npx vitest run --project acceptance tests/acceptance/gateway-examples.test.ts`.

The gateway image is built for x86 processors only. On an Arm Mac it ran through emulation, which worked but is slower. The first run pulls about 1 GB of images.

In recover mode the fake provider ends with one email and two requests at the server (the lost one, and RetrySafe's re-send with the same key). In stop mode it ends with one email and one request, and the agent is told the email may or may not have happened.

## Things to know

- **Run exactly one copy.** The gateway is stateless on purpose: each request may go to a different ready copy of the adapter. RetrySafe's record belongs to one running copy. With several copies, a repeat can land on a copy that never saw the first request and so cannot know about it. Keep `replicaCount` at 1 (it is the default) for an adapter behind RetrySafe.
- **The record lives in the pod.** There is no volume, so the record is gone if the pod is replaced. Calls made before that are then no longer protected. If you need the record to last, run the RetrySafe-wrapped server where you can attach storage, and register it with the gateway as a remote server (the proxy sample's `MCP_PROXY_URL`). That setup was not run.
- **The gateway already tells clients not to retry blindly.** Its documentation says a failed connection is not permission to automatically retry a tool with side effects. RetrySafe is the part that makes the retry safe when the client does ask again.
- **Where the lost reply is.** The example's fake server drops its own reply, between the server and RetrySafe. A reply lost between RetrySafe and the agent is a different case. An agent that asks again with the same operation ID gets the earlier result back. An agent that sends no ID, and asks again, can run the action a second time. See [docs/limits.md](../limits.md).

## What was and was not tested

Tested, on a Mac with OrbStack: the gateway image above on Kubernetes v1.37 (k3s) with the gateway running in anonymous development mode; an adapter registered through `POST /adapters`; an agent speaking MCP `2026-07-28` to `/adapters/<name>/mcp`; the example server image with a lost reply, in recover and in stop mode; clean-up of every container and volume. Not tested: Docker Desktop's Kubernetes, AKS or any cloud deployment; Entra sign-in and HTTPS; the tool router at `/mcp`; the `mcp-proxy` sample; more than one copy of an adapter; a real provider.
