# RetrySafe behind Obot

[Obot](https://github.com/obot-platform/obot) is a gateway that hosts MCP servers, controls who can reach them, and gives each team one address to connect to. This guide puts RetrySafe's runtime in front of a hosted server that does something real (sends an email, takes a payment), so that a lost reply does not turn into a second email.

Tested with Obot v0.27.0 and RetrySafe built from this repository. What was and was not tested is listed at the end.

## What you get

The agent asks for an email to be sent. The email goes out, but the reply is lost on the way back. Without RetrySafe the agent asks again and the customer gets two emails.

With RetrySafe in front of the server, the request was written down before it went out. When the reply does not come, RetrySafe does one of two things:

- **Recover.** If it has been told how your server takes its idempotency key, it sends the same request again with the same key. The provider recognises the key, does nothing new, and returns the first result. The agent gets the real answer and one email was sent.
- **Stop.** If it has not been told, it does not guess. It tells the agent the email may or may not have gone out, and refuses to send it again until someone has checked with the provider.

Either way the agent's own second try, with the same operation ID, sends nothing.

```
agent  ->  Obot (vMCP)  ->  container: RetrySafe runtime  ->  your server  ->  provider
```

## How a server gets into Obot

Obot runs a hosted server from a catalog entry. The runtime it recommends for your own code is **Containerized**: an image that serves MCP over Streamable HTTP, with the port and path you give. A virtual MCP (vMCP) then groups entries behind one connection address, `https://<your-obot>/mcp-connect/<vmcp-id>`.

RetrySafe's runtime talks over standard input and output. So the image has two parts: a small bridge that listens on a web port, and RetrySafe's runtime with your server behind it. The example image does exactly this. The bridge is `examples/gateways/common/http-bridge.mjs`, about 100 lines with no dependencies. It turns each web request into one line for the runtime and the answer back into the web reply, and adds nothing of its own.

(RetrySafe's own `retrysafe run --http` mode is for a server that is already on the web. It listens on the local machine's loopback address only, so a gateway in another container cannot reach it. That is why the bridge is used here.)

```dockerfile
FROM node:22-slim
# RetrySafe is not on npm yet. Until it is, install it from a build of this repository,
# as examples/gateways/common/Dockerfile does. After the release:
RUN npm install -g @retrysafe/cli
COPY ./my-server /app
COPY http-bridge.mjs /opt/http-bridge.mjs
VOLUME /data
USER node
ENV PORT=8080
ENTRYPOINT ["node", "/opt/http-bridge.mjs", "--port", "8080", "--path", "/mcp", "--", \
  "retrysafe", "run", "--ledger", "/data/ledger.db", "--server-id", "my-server", "--"]
CMD ["node", "/app/server.js"]
```

In Obot, add the entry under **MCP Servers > Add MCP Server > Hosted Server > Containerized**:

- **Image:** your image (a digest is better than a tag).
- **Port:** `8080`. **Path:** `/mcp`. **Health check path:** `/healthz`, which the bridge answers.

Then **vMCPs > Create vMCP**, drag the server in, and copy the connection URL. The same thing as a catalog file, if you manage entries from Git, is the entry's `runtime: containerized` with a `containerizedConfig` holding the image, port and path (see Obot's "Git Catalogs" page). The example does it through the same web interface Obot's own pages use, so that it can run without a browser:

```
POST /api/mcp-catalogs/default/entries   (the entry: runtime "containerized", image, port, path, healthzPath)
POST /api/vmcps                          (one component: that entry)
POST /api/vmcps/<id>/launch              (start it)
```

## Choose what happens to a lost reply

This is set by one flag on `retrysafe run`.

- **No profile (stop).** `retrysafe run -- <your server>`.
- **Profile with `carrier=meta` (recover).** `retrysafe run --profile send_email=<profile.yaml>:carrier=meta -- <your server>`. The profile is an Effect Profile that says how long the provider remembers a key. `carrier=meta` says your server reads the key from `_meta.idempotencyKey`. **Only use it if your server really does.** If it does not, sending again can do the action twice.

If your server takes its key as a tool argument, use `carrier=arg:<name>`. That mode only sends a lost request again after RetrySafe has seen the server's tool list in the same running process. In the example run, the agent's second answer came back as a normal result and not as an error, which suggests that Obot does ask the server for its tools before the first call. Recovery with an argument key was not run behind Obot. The example uses `carrier=meta`.

The example image reads `RETRYSAFE_MODE`: `recover` (default) or `block`. In Obot you set it as a configuration value of the catalog entry (the example does this for `block`).

## What the agent has to do

To be protected against its own repeats, the agent sends the same operation ID every time it asks for the same action, in the request's `_meta` under `com.retrysafe/operation`. Obot passes `_meta` through (the test below depends on it). An agent that sends no ID is still protected against a lost reply, but a second request that looks the same is treated as a new action.

Real clients connect to a vMCP with Obot's sign-in, or with an API key from an agent authorization scope as a bearer token. The example uses the throwaway token that Obot's evaluation mode creates for its owner. None of that changes how RetrySafe works.

## Run the example

```sh
pnpm install && pnpm build          # once, from the repository root
sh examples/gateways/obot/run.sh                 # recover
RS_MODE=block sh examples/gateways/obot/run.sh   # stop
```

It starts Obot in its Docker evaluation mode (this gives Obot the Docker socket, so it is for a machine you trust), creates the entry and the vMCP, runs a stand-in agent that sends one email and asks again with the same ID, and asks the fake provider how many emails it really sent. It ends with `OK` only if the answer is exactly one. Obot reads its server catalog from the internet when it starts, and the first run pulls an image of about 1.3 GB. It removes the containers, network and volume it made; set `RS_REMOVE_IMAGES=1` to remove the images too. A test runs both modes: `RETRYSAFE_GATEWAYS=obot npx vitest run --project acceptance tests/acceptance/gateway-examples.test.ts`.

In recover mode the fake provider ends with one email and two requests at the server (the lost one, and RetrySafe's re-send with the same key). In stop mode it ends with one email and one request, and the agent is told the email may or may not have happened.

## Things to know

- **Where the record lives.** In Obot's Docker mode the catalog entry has no setting for a volume, so RetrySafe's record is inside the container. It survives a restart of that container. It does not survive Obot recreating the container, which it does when the entry's settings change. Calls made before that are then no longer protected. If you need the record to last, run the RetrySafe-wrapped server yourself, where you can mount a volume, and add it to Obot as a Remote Server. That setup was not run.
- **One copy.** RetrySafe's record belongs to one running copy of the server. Do not scale the entry to several copies that share nothing, because a repeat can land on a copy that never saw the first request.
- **Network.** The server container joins Obot's Docker network, and has the same access to the internet as any container there. The example's server needs none.
- **Where the lost reply is.** The example's fake server drops its own reply, between the server and RetrySafe. A reply lost between RetrySafe and the agent is a different case. An agent that asks again with the same operation ID gets the earlier result back. An agent that sends no ID, and asks again, can run the action a second time. See [docs/limits.md](../limits.md).
- **Old server versions.** Obot connected to the example server as it is, with nothing in between.

## What was and was not tested

Tested, on a Mac with OrbStack: Obot v0.27.0 in Docker mode with the bootstrap owner; a catalog entry, a vMCP and an agent over Streamable HTTP through `/mcp-connect/<id>`; the example server image with a lost reply, in recover and in stop mode; clean-up of every container, network and volume. Not tested: Obot on Kubernetes; an authentication provider, OAuth sign-in or API keys; Git catalogs; the Remote Server route; filters; more than one user; a real provider.
