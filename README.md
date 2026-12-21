# RetrySafe

Never blindly retry a state-changing agent action. Know whether it happened first.

[![RetrySafe MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/retrysafe/retrysafe/badges/score.svg)](https://glama.ai/mcp/servers/retrysafe/retrysafe)

> **Early release (0.1.0).** Expect rough edges. [docs/limits.md](docs/limits.md) says plainly what it does not cover.

## The problem

Your agent asks a tool to refund a customer. The tool sends the request to Stripe. Then the connection drops and the agent gets a timeout.

Did the refund happen?

The agent does not know. Most agents do the obvious thing and try again. If the first request had already gone through, the customer is now refunded twice. The same thing happens with emails, payments, orders and cloud servers.

RetrySafe handles this in two ways:

- **It tests.** `retrysafe test` loses replies on purpose and tells you whether your server does the action twice.
- **It protects.** `retrysafe run` sits between your agent and your server. It writes down every action that changes something before it goes out. If a reply is lost, RetrySafe never simply runs the action again. If a profile tells it how your server passes the provider's duplicate-protection key (idempotency key), it retries with that same key, and the provider returns the first result instead of acting twice. Otherwise, it stops and asks you.

## 60-second demo

An agent charges a customer $20. The reply is lost on the way back. The agent asks again, as many agents do. The demo plays that against three setups and counts the charges on a fake Stripe: a plain MCP server (charged twice), the same server with RetrySafe in front (charged once, and the agent is told it cannot tell), and the hardened Stripe server (charged once, and the agent gets the first result back).

```sh
pnpm install && pnpm build   # once, from a clean checkout
pnpm demo                    # about a minute; add --fast to skip the pauses
```

It runs on your machine only. Nothing real is charged and nothing goes over the network. The plain server is a stand-in written for the demo, not the official Stripe server.

A recording is in [`docs/demo/duplicate-charge.cast`](docs/demo/duplicate-charge.cast) (asciicast v2; play it with `asciinema play`, or paste it into the asciinema web player). `pnpm demo --record <file>` writes a new one.

## Install

You need Node 22 or newer. Run it with no install:

```sh
npx @retrysafe/cli test -- node my-server.js
```

Or install it once with `npm install -g @retrysafe/cli`.

To build it from source instead, you also need pnpm.

```sh
git clone https://github.com/retrysafe/retrysafe.git
cd retrysafe
pnpm install
pnpm build
node packages/cli/dist/bin.js --help
```

The examples below say `retrysafe`. If you built from source, read that as `node packages/cli/dist/bin.js`.

## Test your own server: `retrysafe test`

```sh
retrysafe test -- node my-server.js
```

Everything after `--` is the command that starts your MCP server over stdio. RetrySafe starts it, finds the tools that change something, and runs ten checks (A to J) on each. The checks lose a reply, send the request again, send it twice at the same moment, kill and restart the server, and more. A stand-in provider counts what really happened.

Options:

| Option | What it does |
|---|---|
| `--tool <name>` | Test only this tool. By default every tool that changes something is tested. |
| `--args <json>` | Arguments for `--tool`, for example `'{"amount": 500, "currency": "usd"}'`. |
| `--out <dir>` | Where to write the report. Default `./retrysafe-report`. |
| `--through-runtime` | Run the same checks with the RetrySafe runtime in front of your server, to show the fix. |
| `--env NAME=VALUE` | Give the server one more environment variable. Repeat it for more. |
| `--pass-env NAME` | Copy one variable from your own environment to the server. Repeat it for more. |
| `--keep-home` | Give the server your real home folder. By default it gets an empty one (see "What environment the server gets"). Prints a warning. |
| `--http-fake <provider>` | Watch the server through a web-API stand-in of `stripe`, `resend`, `github`, `kubernetes`, `shopify` or `generic`. Write `{fake-url}` in an `--env` value to give the server the stand-in's address. |
| `--profile <tool>=<file>` | Use an Effect Profile to say where a tool takes its idempotency key, instead of guessing. Add `:carrier=meta` or `:carrier=arg:<name>` to say how the server receives it. The profile is checked first. Repeat it for more tools. |

Tools that say they are read-only are skipped and listed in the report. Name one with `--tool` to test it anyway. One of the ten checks (J) tests whether a tool that claims to be safe to repeat really is.

### What your server has to do

The harness never takes the server's word for what it did. It asks a stand-in provider. So your server has to reach that stand-in in one of two ways:

- **The state file.** The harness sets `RETRYSAFE_FAKE_PROVIDER_STATE` to the path of an empty file. Your server (a test build, a wrapper, a shim around its SDK) appends one JSON line for each change it commits. The line format is in [docs/report-format.md](docs/report-format.md).
- **The web-API stand-in.** Start with `--http-fake <provider>` and point the server's base URL at the stand-in with `--env NAME={fake-url}`. The stand-in counts every request that would change something. The code is in `packages/tester/src/providers`.

A server that does neither comes back `UNTESTABLE`. RetrySafe does not guess.

One action may make several writes to the provider, for example create an order and then confirm it. The harness measures this with two plain calls first and counts whole actions from then on. If one call does not always make the same number of writes, the tool comes back `UNTESTABLE` with that reason.

### What environment the server gets

Your server does not get your shell's environment. A provider key exported in your shell would otherwise be used for real calls while RetrySafe loses replies and sends requests again on purpose. The server starts with only:

- `PATH`, `USER`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, `SHELL` and `TERM` (on Windows also `SYSTEMROOT`, `COMSPEC`, `PATHEXT` and `WINDIR`);
- an empty home folder (see below);
- your proxy and certificate settings, when set, so that an `npx` or `uvx` start can still reach the package registry behind an office proxy: `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` (and the lower-case forms), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, and `npm_config_proxy`, `npm_config_https_proxy`, `npm_config_noproxy`, `npm_config_cafile`. A proxy address with a login in it is passed on, and it goes through the same live-key check as every other value. If a variable under another name is needed, copy it with `--pass-env`. When the start command is `npx` or `uvx` and the server does not answer, the report says the server may still be downloading or unable to reach the registry, and names `--pass-env`. The first wait for those two commands is 30 seconds;
- the variables the harness sets itself, such as `RETRYSAFE_FAKE_PROVIDER_STATE`;
- what you add on purpose with `--env` and `--pass-env`.

**An empty home folder.** Most tools keep their credentials in files under your home folder: `~/.aws/credentials`, `~/.kube/config`, `~/.npmrc`, `~/.config/gh`, `~/.docker/config.json`. A server that reads them would make real calls on a real account while RetrySafe loses replies and repeats requests. So by default `HOME` (and `USERPROFILE` on Windows) points at a fresh empty folder made for the run and deleted afterwards. `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_CACHE_HOME` are not passed on.

So that `npx`, `uvx` and `pip` still start your server quickly, the server is told where your package caches are, and only the caches: `npm_config_cache` (your npm cache folder), and `UV_CACHE_DIR` and `PIP_CACHE_DIR` when those folders exist. Your `.npmrc` is never read: `npm_config_userconfig` points at a file inside the empty home. If a launcher keeps itself in the home folder (pyenv, rbenv, asdf, uv, Volta), either pass its folder on purpose, for example `--pass-env PYENV_ROOT`, or use `--keep-home`. `uv` keeps its Python installs under the home folder, so a server started with `uvx` may fail to start, or `uv` may download a Python again into the empty home.

`--keep-home` gives the server your real `HOME` instead and prints a one-line warning that it can read credential files there. Use it only for a server you have already pointed at a stand-in provider.

This is not a sandbox. A server that looks your home folder up another way (the system user database, or an absolute path such as `/Users/you/.aws`) can still find it. The empty home stops the normal way tools find their credentials, nothing more.

The server also runs in the folder you start the test from. A `.env` file there is not hidden: a server that loads it gets the keys in it, live ones included. The system keychain, and git settings in that folder, are not hidden either. Run `retrysafe test` from a folder with no live keys in its `.env`. See [docs/limits.md](docs/limits.md).

A value that looks like a live provider key is refused with exit code 2 before anything starts. These are the shapes: Stripe `sk_live_`, `rk_live_` and `pk_live_`; an AWS access key id next to anything that looks like its secret (see below); GitHub `ghp_`, `gho_`, `ghu_`, `ghs_` (the token every GitHub Actions job gets), `ghr_` and `github_pat_`; Slack `xoxb-`, `xoxp-`, `xoxa-`, `xoxr-`, `xoxs-`, `xoxe-`, `xoxc-`, `xoxd-` and `xapp-`; GitLab `glpat-`, `gloas-`, `gldt-`, `glrt-`, `glrtr-`, `glcbt-`, `glptt-`, `glft-`, `glimt-`, `glagent-`, `glwt-`, `glsoat-` and `glffct-` (the prefixes in GitLab's own token documentation); npm `npm_` followed by 36 characters; and, from providers that have no test mode and show the prefix in their own documentation, DigitalOcean `dop_v1_`, `doo_v1_` and `dor_v1_`, Notion `ntn_`, Sentry `sntrys_` and `sntryu_`, Neon `napi_`, Supabase `sbp_` and `sb_secret_` and Grafana service accounts `glsa_`, each followed by at least 16 more characters. None of those providers has a test token, so any token of those shapes is live. A letter or digit directly before the prefix means it is not a match, so an ordinary word that happens to contain one is not refused. Only these shapes are refused. A key from another provider with no recognisable shape (a Resend key, for one) cannot be told apart from a test key, so it is passed with a warning.

**AWS** has no test keys, and a key id (`AKIA` or `ASIA` and 16 more characters) is not secret by itself, so it is refused when something that looks like its secret is anywhere in what the server and the tool are given: a variable, flag or JSON key with "secret", "token", "password" or "credential" in its name (`AWS_SECRET_ACCESS_KEY`, `--secret-key`, `secretAccessKey`), or a 40-character base64-looking value. The id and its secret do not have to be in the same place: an id in the arguments with the secret in the environment is refused, and so is the reverse. AWS's own documented example ids, which end in `EXAMPLE`, are not keys and are not refused.

**In the environment** means anything given with `--env` or `--pass-env`, and anything the harness itself sets. **In the tool arguments** means every string value anywhere in the JSON given with `--args` (nested objects and lists too; the JSON keys are not checked), which the harness sends to the tool on every call; a refusal names the JSON path, such as `args.api_key`, and never the value. If the check cannot finish looking, it refuses too and does not let the value through: JSON nested more than 40 levels deep, or one string with more than 64 long runs of letters and digits (more than it decodes), exits 2 and names where, so shorten or flatten that value. A malformed `--args` value is never repeated in the error message. **In the arguments** means the server command and every word after it, wherever the key sits in the word: `--api-key=KEY`, `--api-key KEY` (the value is its own word), `Authorization: Bearer KEY` or a bare `Bearer KEY` (as passed to a stdio bridge such as `mcp-remote --header`), a `Basic` authorization header (base64 of the key), a URL with the key in its query (`?api_key=KEY`) or as its password (`https://user:KEY@host`), a JSON string with the key in it, and any of those percent-encoded. The same shapes apply in all three places, in the same decoded forms, with the same refusal. The message names the variable, the JSON path of a tool argument, or the position of the word in the command (the command itself is word 1) and the flag before it, and never prints the key or any part of it. `--through-runtime` and the GitHub Action's `command` and `args` inputs are checked the same way, before anything starts.

Some keys, such as a Resend key, carry no live or test marker, so RetrySafe cannot tell them apart. If you pass a variable whose name contains `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `AUTH`, or a name that points at a credentials file (one containing `CREDENTIALS`, such as `GOOGLE_APPLICATION_CREDENTIALS` or `AWS_SHARED_CREDENTIALS_FILE`, or ending in `_FILE` and also mentioning a key, secret, token, credential or auth), it warns that real calls may reach the real provider unless the server is pointed at the stand-in provider, and goes ahead. A key like that given in the arguments is not warned about either: use test keys, and point the server at a stand-in.

### Reading the result

You get one result for the run:

| Result | Meaning | Exit code |
|---|---|---|
| `SAFE` (Safe) | At least one tool was tested, and none of them did an action twice after a lost reply. | 0 |
| `DUPLICATES` (Repeats) | At least one action happened more than once. | 1 |
| `UNTESTABLE` (Could not be tested) | There was nothing to test, the server would not start, or there was no way to see what it did. | 3 |

Exit code 2 means the command line was wrong or a live-looking key was refused. Exit code 4 means RetrySafe itself hit an unexpected error: there is no result, and it is never reported as 1. Each tool also gets its own result, and each of the ten checks is `PASS`, `FAIL` or `NOT_APPLICABLE`. `FAIL` on one check does not always mean a duplicate. The report says which.

Three files are written to the output folder:

- `report.md`: the result for people.
- `report.json`: the full result, for programs. See [docs/report-format.md](docs/report-format.md).
- `badge.svg`: a status badge with three states: "safe on lost response", "duplicates on lost response" and "untested".

The badge is a local file. You can commit it or attach it to a release. For a hosted report page and a badge link, run the GitHub Action with `upload: true` (see [action/README.md](action/README.md)); the command line's own `--upload` does nothing yet. `retrysafe test <url>`, for servers that are already running at a web address, is not available yet either.

The report holds tool names, counts and plain-language results. It never holds tool arguments, tool output or any credential.

### In GitHub Actions

The [`action/`](action/README.md) folder has a GitHub Action that runs `retrysafe test` and fails the job on `DUPLICATES`.

## Protect an agent: `retrysafe run`

Put RetrySafe in front of your server. Point your agent at this command instead of the server.

For a server that starts from a command (stdio):

```sh
retrysafe run -- node my-server.js
```

In an MCP client's config, that looks like this:

```json
{
  "mcpServers": {
    "my-server": {
      "command": "retrysafe",
      "args": ["run", "--", "node", "my-server.js"]
    }
  }
}
```

For a server that is already running at a web address:

```sh
retrysafe run --http https://example.com/mcp --port 8787
```

This starts a local endpoint on 127.0.0.1. Point your agent at it instead of the real address. If a connection breaks and the agent sends the same action again, it is stopped, not repeated.

Run it on the same machine as your agent. RetrySafe notices that an agent gave up on a reply when the agent hangs up before the reply has been fully sent. An agent on another machine may hang up while the reply is already on its way; RetrySafe then counts the reply as received. If that agent sends the same action again without an operation ID, it can run twice. An agent that passes an operation ID gets better protection, from any machine: the same ID with the same details never runs twice through this RetrySafe. That holds only for calls that go through RetrySafe's record, and, if your server takes its key as a tool argument, only with the `arg:` option below set up right.

If your server takes its key as a tool argument, say so with `carrier=arg:<name>`, and RetrySafe follows one rule about it. If the agent's call already has a value in that argument, that value is the operation ID. RetrySafe passes it through unchanged and never overwrites it, so an agent that sends the same refund twice with its own `operation_id` gets one refund. If the argument is missing or empty, RetrySafe fills it in with its own operation ID. An ID that RetrySafe made can be sent back either in `_meta` or in that argument, and RetrySafe treats the two as the same operation. The same goes for an ID the agent chose: sent first in the argument and later in `_meta`, or the other way round, it is one operation. The argument that holds the ID is not counted as part of what the action is, and an empty or null value there counts as missing, so while the earlier outcome is still unknown, a retry that only adds, leaves out or blanks it is still the same action. Do not rely on that: keep sending the same ID. Once the earlier call has succeeded and its reply was delivered, a call with no ID is a new action, so keep sending the same ID. A key of only spaces is not blank: like any key with a space in it, it is refused (see below). Without any `carrier` option, and with no declaration from the server, RetrySafe compares the arguments exactly as sent, so an empty string, null and a missing field count as different calls. When a wrapped server refuses a call with a short reason code, RetrySafe passes that code on to the agent as `server_reason_code` in its uncertain answer only if the code is on a fixed list, and never the server's raw message. The list is the hardened servers' own codes (`invalid_arguments`, `operation_id_required`, `provider_error`, `provider_unreachable`, `internal_error`, `idempotency_key_conflict`, `idempotency_key_in_progress`, and `invalid_operation_id`, which no hardened server sends now but which a wrapped server may), RetrySafe's own `retrysafe.*` codes, the JSON-RPC names (`parse_error`, `invalid_request`, `method_not_found`, `invalid_params`) and a few HTTP-style names (`unauthorized`, `forbidden`, `not_found`, `rate_limited`, `timeout`). Any other code is dropped, and the uncertain answer says the server gave a reason RetrySafe does not pass on. When a wrapped server rejects a call itself with a protocol error, RetrySafe forwards that reply exactly as the server wrote it; it is the server's text, not RetrySafe's.

How an operation ID is read. The runtime (stdio and HTTP) and the hardened servers read it the same way, with one shared rule. An ID can be given in up to three places: the tool argument that carries it (with `carrier=arg:<name>` or the server's own declaration in the runtime, and `operation_id` in the hardened servers), `_meta` under `com.retrysafe/operation`, and `_meta.idempotencyKey`. An empty value or null counts as not given. The call is refused before anything is sent if any place holds a value that is not text (a number, true or false, a list or an object), if two places hold different IDs, or if the ID is not 1 to 255 visible characters with no spaces. Every one of these refusals says the same thing, in the runtime and in the hardened servers: send the operation ID that was used before for this action, as text, in every place where you give one, with exactly the earlier details; do not drop it, switch to another ID or change the details, because that could make the action run twice; if you do not know which ID was used before, run the `retrysafe ops list` command it prints. A new ID is only for a separate action. A badly formed ID also gets one sentence for a first call: if this is the first time you send the action, send a well-formed ID (1 to 255 visible characters, no spaces), or none. The hardened Stripe server's answer to a refund with no operation ID follows the same rule: if you sent this refund before, send it again with the operation ID you used then, as text, with exactly the same details, and the answer prints the `retrysafe ops list` command for finding it; only for a refund you have never asked for before, choose a new operation ID and use it on every retry. The refusal is a JSON-RPC "invalid params" error whose data has `code: "idempotency_key_conflict"`, a `reason` (`not_text`, `different_ids` or `bad_format`), `operation_id: null`, and every value given under `given_ids`: it names none of them as the one to use. The runtime passes a hardened server's refusal on unchanged.

A server can say which argument carries its operation ID. The hardened servers do: on every tool that changes something, `tools/list` carries `_meta["com.retrysafe/carrier"]` with the value `arg:operation_id`. A server's word about itself is not trusted, the same as its tool labels, so RetrySafe uses it for one thing only: reading the agent's operation ID. When the runtime sees the declaration, and you have not set a carrier for that tool, it takes the agent's value in that argument as the operation ID, leaves that argument out when it compares a call with an earlier one, and prints one line at start saying which tools it did this for. An agent that can only fill in tool arguments can then send `operation_id`, and RetrySafe recognises a repeat of the same refund by that ID. The declaration never lets RetrySafe send a call again after a lost reply, even when the tool has a profile. A lost reply stays uncertain and a retry is stopped, with nothing sent, until you check (`retrysafe ops resolve`). Sending again by itself needs you to say so, with `--profile <tool>=<file>:carrier=arg:<name>` (or `meta`). Your own `:carrier=` setting replaces the declaration, and `:carrier=none` makes RetrySafe ignore the declaration for that tool. The runtime ignores a declaration of an argument the tool does not list. RetrySafe fixes how it reads each tool's calls and keeps that in its record, so it holds across restarts. It is fixed at the first `tools/list` that shows the tool (the declared argument, or none). If the agent calls a changing tool before any listing, RetrySafe reads that call with no ID argument, and the first listing then decides; but if one of those early calls is still unsettled at that listing, "no argument" stays until it is settled, with a warning that says why and how to settle it. After that, a server that changes or drops its declaration, or adds one, changes nothing: RetrySafe prints a warning that it ignores the change, and keeps comparing every retry with earlier calls the same way. Only your own `:carrier=` setting replaces what was kept, and only once every earlier call of that tool is settled. A call is unsettled while it is still running, while it may have happened, while it was found or resolved as not happened and waits for its retry, and while its reply never reached the agent. If your setting would change how such a call is read, RetrySafe does not apply it yet: it keeps the old reading, runs that tool as if it had no carrier setting, so nothing of it is sent again on its own, and prints how many calls are unsettled with the exact `retrysafe ops list` and `retrysafe ops resolve` commands. Once they are all settled, the setting applies at the next call or listing of the tool, and the runtime says so. So neither a changed listing nor a changed setting can turn a blocked retry into a send, and two different calls are never treated as one. One thing changes for calls that had already finished: after the reading changed, a retry of one of them with the same operation ID is refused, with nothing sent, and the refusal names the `retrysafe ops list` command to see what happened. Over HTTP, all sessions of one runtime share one rule per tool. A server that declares nothing behaves exactly as described above: without a `carrier` option the runtime does not read an argument as the operation ID. Most MCP clients list the tools before they call one, but RetrySafe cannot count on that, and nothing depends on it for safety.

If a hardened server sits behind a runtime that reads no ID argument for that tool (the agent called it before any listing and no listing has been read yet, an early call is still unsettled, or you set `carrier=none`), the runtime puts its own operation ID in `_meta`. If the agent put an ID only in the argument, the server sees two different IDs and refuses the call, sending nothing. Give the same ID in every place, or set `carrier=arg:operation_id`. With `carrier=none` in front of a hardened server, an ID given only as an argument is always refused this way, because the runtime's own key is then a second ID. Behind the plain wrap command, with or without a profile, a lost reply from a hardened server stays uncertain and every retry is blocked, with nothing sent, until someone, a person or a script, checks with the provider and runs `retrysafe ops resolve`. Automatic recovery needs the profile and `carrier=arg:operation_id` together.

A record written by a pre-release development build of RetrySafe (format 7 or older; the builds of October 13 wrote format 7) is refused. The runtime does not start, changes nothing in the file, and says so, with a command to move it aside. The command moves the ledger's `-wal` and `-shm` files too, when they exist: they can hold the newest records, and leaving them behind can empty the old file. Those builds did not record how they read each tool's calls, so RetrySafe cannot tell whether a retry would be the same action. Once the file is moved aside, the calls in it are no longer protected. `retrysafe ops list` and `retrysafe ops resolve` give the same message for these records. See [docs/limits.md](docs/limits.md).

> **Warning: `carrier=meta` is only safe for servers that read `_meta.idempotencyKey`.** If your server ignores that key, RetrySafe still sends the same request again after a lost reply, and the wrong choice can lead to a duplicate. Check your server's documentation before you use it. If it takes the key as a tool argument, use `arg:<name>` instead.

Options for both forms:

| Option | What it does |
|---|---|
| `--ledger <path>` | Where to keep the record of actions. Default: one file per server, named after `--server-id`, in `$XDG_STATE_HOME/retrysafe` or else `~/.retrysafe`. It is the same file whatever folder you start from. |
| `--server-id <id>` | A name for this server in the record. Default: the command's name and a short code made from the whole command line, so two different servers never share a record. With `--http`, the default is the address's host and path. |
| `--profile <tool>=<file>[:carrier=meta\|arg:<name>\|none]` | Use an Effect Profile (see below) for this tool. Can be repeated. Add `:carrier=` to say how your server takes the key that stops repeats: `arg:<name>` if it takes it as the tool argument `<name>` (the agent's own value there is used as the operation ID and never overwritten; RetrySafe fills it in only when it is missing or empty), or `meta` if it reads `_meta.idempotencyKey`. With a carrier, a lost reply is recovered by sending the same request again with the same key, but only while the profile says the provider still remembers the key. Without one, a lost reply stays uncertain and nothing is sent again, even when the server declares an argument for its key: that declaration is only used to read the agent's operation ID, and only the one RetrySafe kept for the tool the first time it needed it. `none` makes RetrySafe ignore the server's declaration for this tool. Any `carrier` you set also replaces how RetrySafe reads that tool's calls (see above). An `arg:` name is checked against the tool's own list of arguments when your agent lists the tools. A name the tool does not list is refused with a message, and the tool is then treated as having no carrier. `meta` prints a warning at start: most servers do not read that key, and if yours does not, the recovery can repeat the action. |
| `--trust-annotations` | Believe the server's own read-only labels on its tools. Off by default: a tool with no label is treated as one that changes things. |
| `--call-timeout-ms <ms>` | How long to wait for a reply to an action that changes something. Default 30000. It counts from the last message the server sent about that call, and it stops counting while the agent is being asked something the server asked during the call, until the agent answers. With `--http`, a keep-alive line does not count, and in the same session (2025-11-25) a question the server sent on the session's message stream pauses it too. |
| `--call-max-ms <ms>` | The most one action that changes something may take in all. Default 600000 (10 minutes). Unlike `--call-timeout-ms` it also counts while a question is waiting, so a call cannot hang for ever. A call that reaches it ends as "may or may not have happened" if it could have run. |
| `--team-profiles` | Also use your team's shared profiles (Team plan and above). Needs your team key in the environment variable `RETRYSAFE_TEAM_KEY`, never as an option. The key is never printed and is the only thing sent: one request, nothing from your machine. Each team profile is laid over the `--profile` you gave for the same provider and operation, and can only make handling stricter, never looser; anything looser is kept as yours and listed. A team profile with no `--profile` of yours is used with `--profile <tool>=team:<provider>/<operation>`, at the COMMUNITY trust level. If the profiles cannot be fetched, the key is refused or a profile is not valid, nothing runs. |
| `--team-profiles --dry-run` | Print the address that would be fetched and the name and hash of each team profile, then stop. No server starts and nothing runs. `--site <address>` changes the site (default `https://retrysafe.com`). |
| `--port <n>` | With `--http` only. Local port to listen on. Default is any free port, printed on start. |

If RetrySafe was cut off in the middle of an action in an earlier run, it marks that action UNCERTAIN on the next start and tells you.

One copy of a server can use its record at a time. If two agent apps start the same server the same way, the second one refuses to start until the first stops. Give one of them its own `--ledger` or `--server-id` to run both.

When RetrySafe answers with the result of an earlier request instead of running the action again, the answer says so in its first line, for example: "This is the result of an earlier identical request whose reply did not reach you. RetrySafe did not run it again, so nothing new happened." If you sent no operation ID, sending the same call again runs it again as a new action. If you sent an operation ID, sending it again with that same ID gives the same earlier result, and a new operation ID is what runs it again on purpose.

The answer is the earlier result exactly as the tool first returned it. RetrySafe does not add or change any field of the tool's structured output, so a client that checks that output against the tool's declared shape accepts it. The machine-readable label is in the result's `_meta`, under the key `com.retrysafe/repeat`. When RetrySafe no longer has the earlier result and the tool declares a fixed output shape (or RetrySafe has not seen the tool listed, for example after the HTTP runtime restarted), the answer is marked as an error, with no structured output, and says in words that the action succeeded and was not run again, rather than inventing output that does not fit. An agent that reads only the error flag and sends the action again with a new operation ID makes a second effect; the text says plainly not to (see [docs/limits.md](docs/limits.md)).

RetrySafe's own tool-result answers (an action that may have happened, a blocked retry, an action that did not run, and a repeat with no kept result; in the hardened servers also an operation ID that conflicts and an internal error) always carry their machine-readable details in the result's `_meta`, under the key `com.retrysafe/answer`: for example `{ code: "retrysafe.uncertain", operation_id, next_actions }`. They also carry the same object as `structuredContent`, but only when RetrySafe knows the tool declares no output schema, because it has seen the tool in a `tools/list` without one. When the tool declares an output schema, or RetrySafe has not seen it listed, there is no `structuredContent`: a client that checks structured output against the tool's schema checks it even on an error, and RetrySafe's details would not fit. The plain-words text is the same either way. A script that reads the code should read `_meta["com.retrysafe/answer"]` first. In both runtimes, an operation ID that conflicts, an action still in progress, an internal error and a call that could not be sent are protocol errors, not tool results: their code is in the error's `data`.

The hardened servers speak two MCP protocol versions, 2026-07-28 and 2025-11-25. At the start-up handshake a client that asks for one of them gets that version. A client that asks for any other version gets 2026-07-28. The official TypeScript client 1.32.1 asks for 2025-11-25, so it connects to both hardened servers as it is. Under 2026-07-28 every request carries `_meta`; under 2025-11-25 `_meta` is optional, and the operation ID is read the same way under both: the tool's `operation_id` argument, `_meta["com.retrysafe/operation"]` or `_meta.idempotencyKey`.

Both runtimes pass the handshake through unchanged, so the version is whatever the client and the wrapped server agree on. The stdio runtime works the same under either version. The HTTP runtime works with either version too, and this is exactly what it does:

- Under both versions: when the server answers a protected call with a stream of messages, the client gets a stream too. Progress messages, and questions the server asks during the call such as a confirmation prompt, reach the client as they come, and the client's answers go back to the server. Only the server's final answer is replaced by RetrySafe's own, as the last message. The call's time limit (`--call-timeout-ms`, 30 seconds by default) counts from the server's last message, and it stops counting while the client is being asked something: a question the server sent on that call's own stream or, in the same session, a question it sent on the session's message stream, until the client answers. A second limit, `--call-max-ms` (10 minutes by default), counts the whole call even while a question waits. Keep-alive lines from the server are passed on to the client and do not count as messages. A call whose stream grows past 16 MB in total ends as "may or may not have happened". A server that answers with one plain reply is handled exactly as before.
- Under 2025-11-25 only: the runtime passes on the `MCP-Protocol-Version` and `Mcp-Session-Id` headers as they come, and relays the session's `GET` stream and `DELETE` when they carry a session id. When the server has ended a session and refuses a protected call with 404, nothing ran: the client gets the server's own 404, starts a new session, and can send the call again with the same operation ID. If an earlier send of that operation may have gone through, the call stays blocked, as any unclear action does. When the server ends a call's stream early so the result can be picked up later, the runtime picks it up itself and hands it to the client. 2026-07-28 has no sessions and no picking up later, so none of this happens under it.
- Under both versions, and in both runtimes: when a server answers a protected call with the error "URL elicitation required" (code -32042), RetrySafe takes it as proof that nothing ran. The client gets the server's error with its link, unchanged, and the same operation ID can be sent again once the user has finished at the link. If an earlier send of that operation may have gone through, the call stays blocked and the client still gets the link.
- Limits, in [docs/limits.md](docs/limits.md): a client cannot pick up a protected call's stream again through the runtime (if its connection drops, it sends the call again with the same operation ID and gets the kept result, unless the call was waiting on that client's answer to a question, which then ends it as "may or may not have happened"), a server's `GET` stream without a session is refused, a call ends when a time limit runs out even if the server finishes a moment later, and a server that runs an action and then answers 404 or 400 in a session, or -32042, can have it run twice.

**How the HTTP runtime handles a streamed answer and its time limit.** These hold under both protocol versions.

1. A streamed answer from the server to a protected call now reaches a client that accepts streams as a stream. Before, the runtime always collapsed it into one plain reply. The client still gets RetrySafe's own answer as the last message.
2. A protected call's time limit is now an idle limit (`--call-timeout-ms`, 30 seconds by default, counted from the server's last message and paused while the client is being asked something) plus an overall cap (`--call-max-ms`, 10 minutes by default), instead of a flat 30 seconds in total.

The stdio runtime has the same two limits. Its time limit (`--call-timeout-ms`, 30 seconds by default) counts from the last message the server sent about the call, and it stops counting while the agent is being asked something the server asked during the call (a confirmation prompt, a request to the agent's own model, or a request for its folders), until the agent answers. A second limit, `--call-max-ms` (10 minutes by default), counts the whole call even while a question waits. A server's progress messages count only when they carry the call's own progress token, so a progress message for another call does not keep this one alive. If the agent goes away, its unanswered questions no longer pause anything. A call that reaches either limit ends as "may or may not have happened", even if the server finishes a moment later. See [docs/limits.md](docs/limits.md).

## See what happened: `retrysafe ops list`

```sh
retrysafe ops list
retrysafe ops list --state UNCERTAIN
retrysafe ops list --server-id my-server
retrysafe ops list --ledger path/to/ledger.db
```

This lists the recorded actions: an id, the tool, the age, and what the state means in plain words, with the state's name in brackets. With no option it reads the only record in the state folder; if there are several, it lists them and asks which. It only reads the record. It never changes or upgrades it: a record written by a pre-release development build is refused, with a command to move it aside, as described above. What you may see:

| Plain words | Meaning |
|---|---|
| may have happened, check before retrying | RetrySafe does not know. It will not run the action again. |
| provider shows no record, RetrySafe is not sure | A check found nothing, but a check can be wrong, so this is not proof. |
| happened | The provider confirmed it. |
| did not happen | The request never left, or the provider refused it, with nothing unclear before. |

If the record holds a time in the future, the list warns you: until the clock passes that time, RetrySafe will not send any recorded action again on its own. Check the system clock.

## Settle an uncertain action: `retrysafe ops resolve`

When RetrySafe cannot tell whether an action happened, it blocks it and prints the two commands that clear it, with the operation ID filled in. Check with the provider first, for example in the Stripe dashboard, and then record what you found. Settling without checking is a guess, and a wrong guess can make the action run twice or not at all:

```sh
retrysafe ops resolve 01KABCDEF0123456789XYZ --confirmed --note "Stripe dashboard shows refund re_123 for this charge" --server-id my-server
retrysafe ops resolve 01KABCDEF0123456789XYZ --not-executed --note "no refund on the charge in the dashboard" --server-id my-server
```

`--confirmed` means it happened. After it, an identical request with no operation ID runs as a new, separate action. `--not-executed` means it did not happen. After it, a retry with the same operation ID sends it once.

The note is required, and it is saved with your user name and the time. The printed commands carry a placeholder note, `<describe what you checked with the provider>`, and that placeholder is refused, and so are stand-ins such as `todo`, `tbd`, `n/a`, `none`, `x` and `test`, and any note under 12 characters once punctuation is stripped: write what you actually checked. The command only updates RetrySafe's record. It sends nothing and asks no provider. It works only on an action whose outcome is not known; anything already known is refused. It can be run from a script or by an agent, so RetrySafe can run unattended. Each settle records how it was run: by a person at a terminal (both input and output are a terminal), or by a script or agent (anything else). `retrysafe ops list` shows that, with the note, under each action settled by hand; records from before this was kept show "how it was settled was not recorded". An agent driving a pseudo-terminal can look like a person at a terminal. See [what RetrySafe does not promise](docs/limits.md).

## Send your history to your team: `retrysafe history upload`

Optional, and only if your team has hosted history. Nothing is sent unless you run it.

```sh
npx @retrysafe/cli history upload --dry-run          # shows every record, sends nothing, needs no key
RETRYSAFE_TEAM_KEY=... npx @retrysafe/cli history upload
```

Each finished action goes as five things and nothing else: a hash of its operation ID, the tool name, how it ended, the times, and who settled it by hand, if anyone did. Inside GitHub Actions it also adds a CI marker: the repository, the run number and the commit. That is on by default; set the Action's `history-ci-marker` input to `false` (or pass `--no-ci` to the command) to leave it out. Never the arguments, the provider's answer, your notes or any customer data. The key is read from the environment only and is never printed. Without it nothing is sent. The GitHub Action can run it for you (see [action/README.md](action/README.md)).

## Add a profile

An Effect Profile is a small YAML file that says how one provider operation behaves: whether it accepts a key to prevent repeats, how long the key lasts, and how to check whether an action happened. RetrySafe uses it to know whether a lost reply can be recovered by sending the same request again with the same key, before it lets anything run again.

Profiles live in [`profiles/`](profiles), one file per operation, at `profiles/<provider>/<operation>.yaml`. To add one:

1. Copy a similar file, for example `profiles/stripe/refunds.create.yaml`.
2. Fill in only what the provider's own documentation says, and list the documentation links under `evidence`. If the documentation does not say, write `null` and add a comment saying so. Do not guess.
3. Set `trust_level` to `DOCUMENTED`. `VERIFIED` is only for profiles that have also been fault-tested against the provider's sandbox.
4. Check it with `retrysafe profile validate profiles/<provider>/<operation>.yaml`, or a whole folder with `retrysafe profile validate profiles`. It prints one line per file and every problem with the field it is in. In this repository, `pnpm profiles:validate` checks them all.
5. Use it with `retrysafe run --profile <tool>=<path to file> -- ...`.

## What we do not promise

- **No guarantee of "exactly once" against any third party.** We cannot make a provider do what its API does not allow. RetrySafe can only avoid sending a repeat when it cannot tell what happened.
- **When RetrySafe cannot tell, it stops and asks.** It does not guess. A guess is how the second charge happens.
- **UNCERTAIN is a feature, not a bug.** An action stuck in UNCERTAIN means RetrySafe prevented a repeat it could not prove was safe. You may have to look at it yourself.
- **A Safe result covers the cases we test.** It means no check we ran produced a repeat. It does not mean no failure is possible.
- **A tool's own labels are not trusted by default.** A tool with no label is treated as one that changes things and cannot be safely repeated. `--trust-annotations` makes RetrySafe believe a server's read-only labels, and that is your call.
- **We take a server's word about where it takes its key.** If a server says it dedupes on one argument and does not, RetrySafe can send a repeat it should have blocked. The other cases outside our assumptions are listed in [docs/limits.md](docs/limits.md).

## Licence and contributing

RetrySafe is licensed under Apache-2.0. See [LICENSE](LICENSE).

Contributions are welcome. We use the Developer Certificate of Origin: sign off every commit with `git commit -s`. [CONTRIBUTING.md](CONTRIBUTING.md) has the details, including how to set up and what must pass before a pull request is merged. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## Contact

hello@retrysafe.com
