# RetrySafe behind the Docker MCP Gateway

The [Docker MCP Gateway](https://github.com/docker/mcp-gateway) runs MCP servers as containers and gives your agent one place to connect to. This guide puts RetrySafe's runtime in front of a server that does something real (sends an email, takes a payment, creates a ticket), so that a lost reply does not turn into a second email.

Tested with gateway release v0.44.1 and RetrySafe built from this repository. What was and was not tested is listed at the end.

## What you get

Your agent asks for an email to be sent. The email goes out, but the reply is lost on the way back. Without RetrySafe the agent asks again and the customer gets two emails.

With RetrySafe in front of the server, the runtime wrote the request down before it went out. When the reply does not come, it does one of two things:

- **Recover.** If it has been told how your server takes its idempotency key (see "Choose what happens to a lost reply"), it sends the same request again with the same key. The provider recognises the key, does nothing new, and returns the first result. The agent gets the real answer and one email was sent.
- **Stop.** If it has not been told, it does not guess. It tells the agent the email may or may not have gone out, and refuses to send it again until someone has checked with the provider. One email was sent, or none.

In both cases the agent's own second try ("asking again with the same operation ID") sends nothing.

```
agent  ->  Docker MCP Gateway  ->  container: RetrySafe runtime  ->  your server  ->  provider
```

## Put your server behind RetrySafe

The gateway starts a container from an image and talks to it over standard input and output. So the image has to start RetrySafe, and RetrySafe starts your server.

```dockerfile
FROM node:22-slim
# RetrySafe is not on npm yet. Until it is, install it from a build of this repository,
# as examples/gateways/common/Dockerfile does. After the release:
RUN npm install -g @retrysafe/cli
COPY ./my-server /app
VOLUME /data
USER node
ENTRYPOINT ["retrysafe", "run", "--ledger", "/data/ledger.db", "--server-id", "my-server", "--"]
CMD ["node", "/app/server.js"]
```

`--ledger` is where RetrySafe writes down what it sent. It has to be a folder that outlives the container, so the catalog entry below mounts a volume there. If the record is lost, so is the protection.

Add the catalog entry. This one is the file the example uses (`examples/gateways/docker/catalog.yaml`):

```yaml
registry:
  retrysafe-email:
    title: Email server behind RetrySafe
    description: A fake email server with the RetrySafe runtime in front of it.
    type: server
    image: retrysafe-gateway-example:local
    longLived: true
    disableNetwork: true
    command:
      - stdio
    volumes:
      - retrysafe-gateway-docker-data:/data
    tools:
      - name: send_email
```

- `longLived: true` keeps one container running between calls. RetrySafe notices a lost reply in the process that sent the request, so a container that is thrown away after each call is the wrong shape.
- `disableNetwork: true` is for the example, whose fake provider is a file. Your server needs the network it needs. The gateway has `allowHosts` for a short list of addresses.
- The gateway starts containers with `--pull never`, so the image has to be on the same Docker host already.

## Run the gateway

The gateway reads catalogs from `.docker/mcp/catalogs` under its home folder and refuses files from anywhere else. Put the file there as `retrysafe.yaml`, then point your agent's MCP settings at the gateway. This is the form that was tested, using the gateway's own container image:

```sh
docker run -i --rm \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -e HOME=/home/gw \
  -v "$HOME/.docker/mcp/catalogs:/home/gw/.docker/mcp/catalogs:ro" \
  docker/mcp-gateway:v0.44.1 \
  --catalog=retrysafe.yaml --servers=retrysafe-email --long-lived --secrets=none
```

In an agent's settings file that is the `command` and `args` of an MCP server entry, the same way any other stdio server is added. The example script does not mount the folder. It copies the catalog into the gateway's container with `docker cp`, which works the same on every Docker host (on one Mac, a mount from the Documents folder was refused by the operating system). The Docker socket gives the gateway the power to start containers on your machine, so run this on a machine you trust. With Docker Desktop's command line plugin, the project's documentation gives `docker mcp catalog import ./catalog.yaml` and then `docker mcp gateway run --servers retrysafe-email`. That form was not run here.

## What the agent has to do

Nothing special, except one thing. To get protection against its own repeats, the agent sends the same operation ID every time it asks for the same action. MCP clients put it in the request's `_meta` under `com.retrysafe/operation`. The gateway passes `_meta` on to the server, and RetrySafe reads it there. An agent that sends no ID is still protected against a lost reply, but a second request that looks the same is treated as a new action.

## Choose what happens to a lost reply

This is set by one flag on `retrysafe run`.

- **No profile (stop).** `retrysafe run -- <your server>`. A lost reply is reported as "may or may not have happened". Nothing is sent again.
- **Profile with `carrier=meta` (recover).** `retrysafe run --profile send_email=<profile.yaml>:carrier=meta -- <your server>`. The profile is an Effect Profile that says how long the provider remembers a key. `carrier=meta` says your server reads the key from `_meta.idempotencyKey`. **Only use it if your server really does.** If it does not, sending again can do the action twice.

If your server takes its key as a tool argument, use `carrier=arg:<name>` instead, with one catch that is specific to this gateway. The gateway asks the server for its list of tools once, at start-up, in a short-lived container of its own. The container that handles your calls is a different one, and RetrySafe there has not seen the tool list. Without it, RetrySafe will not send an argument-keyed request again (it cannot check the argument's name). It stops instead, which is safe. Use `carrier=meta` for recovery here.

The example container reads `RETRYSAFE_MODE`: `recover` (default) or `block`.

## Run the example

```sh
pnpm install && pnpm build          # once, from the repository root
sh examples/gateways/docker/run.sh                 # recover
RS_MODE=block sh examples/gateways/docker/run.sh   # stop
```

The script builds the example image, starts the gateway, runs a stand-in agent that sends one email and then asks again with the same ID, and asks the fake provider how many emails it really sent. It ends with `OK` only if the answer is exactly one. It removes the containers, network and volume it made. Set `RS_REMOVE_IMAGES=1` to remove the images too. A test runs both modes: `RETRYSAFE_GATEWAYS=docker npx vitest run --project acceptance tests/acceptance/gateway-examples.test.ts`.

What a run looks like in recover mode:

```
agent: sending the email (operation ID gateway-example-...)
agent: first answer: {"to":"customer@example.com", ... "id":"send_email_000001"}
agent: asking again with the same operation ID
agent: second answer: This is the result of an earlier request with the same operation ID. RetrySafe did not run it again, so nothing new happened. ...
emails really sent:                   1
requests that reached the server:     2
```

Two requests reached the server because RetrySafe sent the lost one again, with the same key. The provider counted one email. In stop mode the numbers are 1 and 1, and the agent is told the email may or may not have happened.

## Things to know

- **The record must survive.** The volume holds RetrySafe's record. If the container is recreated without it, calls made before are no longer protected.
- **The lost reply is simulated, and it is lost in one place.** The example's fake server commits the email and then drops its own reply, between the server and RetrySafe. A reply lost between RetrySafe and the agent is a different case. An agent that asks again with the same operation ID gets the earlier result back. An agent that sends no ID, and asks again, can run the action a second time. See [docs/limits.md](../limits.md).
- **Older gateway, newer server.** This gateway release is built on an MCP library that asks for protocol version 2025-06-18, older than the two versions RetrySafe's servers speak (2026-07-28 and 2025-11-25). When a client asks for a dated version older than 2025-11-25, RetrySafe's servers and the example's fake server answer with 2025-11-25, which the gateway accepts. Any other version they do not know still gets 2026-07-28. An earlier release of these servers answered 2026-07-28 to everything it did not know, and the gateway dropped the connection with "unsupported protocol version". RetrySafe's hardened Resend server was also run behind this gateway (v0.44.1), against a fake Resend, with a lost reply: one email was sent.
- **One container at a time on a record.** Containers can use the same record one after another, and the example does. It lists the tools from a short-lived container, which ends, and then serves calls from a long-lived one on the same volume. Two containers must not use one record at the same time. RetrySafe guards a record with a lock file that names the process that holds it, and each container numbers its processes on its own. A second container therefore cannot tell that the first is still running, and often takes the lock instead of refusing to start. When it starts, it marks every call the first container has in flight as "may or may not have happened", which breaks a live call, and the two containers then no longer agree on what was sent. So: one container per server, one volume per server, and do not let the gateway keep a second container running for the same record. This follows from how the lock works. A run of two containers at once was not tested.

## What was and was not tested

Tested, on a Mac with OrbStack: the gateway's container image (v0.44.1) started with a catalog file, as above; an agent talking to it over standard input and output; the example server image with a lost reply, in recover and in stop mode; clean-up of every container, network and volume. Not tested: the Docker Desktop command line plugin and its profiles feature; the gateway's HTTP transports; secrets; a real provider; more than one server behind the gateway.
