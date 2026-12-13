# Report format

`retrysafe test` writes three files into the `--out` directory (default `./retrysafe-report`):

- `report.json`: the full result, for programs. The exact schema is `report.schema.json` in this folder.
- `report.md`: the same result for people, in a layout for people.
- `badge.svg`: the status badge.

The format has a version number. This page describes version 1. Any change that would break an existing reader gets a new number.

## Verdict

| Verdict | Meaning | Exit code |
|---|---|---|
| `SAFE` | At least one tool was tested, and no scenario produced a second action after a lost reply. | 0 |
| `DUPLICATES` | At least one scenario produced more than one action where only one was expected. | 1 |
| `UNTESTABLE` | The server had no tools that change anything, would not start, or gave no way to see what the provider did. | 3 |

Two more exit codes mean there is no verdict:

| Exit code | Meaning |
|---|---|
| 2 | The command line was wrong, or a value that looks like a live provider key (a Stripe live key, an AWS access key next to a secret, a GitHub, Slack, GitLab, npm, DigitalOcean, Notion, Sentry, Neon, Supabase or Grafana token: the exact shapes are listed in the README, "What environment the server gets") was found in the server's environment, in its start command or in the tool arguments (`--args`) and refused. Nothing was started. |
| 4 | An unexpected internal error. It is not a verdict and is never 1, which means DUPLICATES. A `report.json` left in the output folder is from an earlier run: do not read it as this run's result. |

The server under test starts with a short allow-list of environment variables, not your whole environment, and with an empty home folder, not yours; see the README, "What environment the server gets".

Every `report.json` written today passes `report.schema.json`, and the results store accepts exactly that file. A test in the repository (`tests/acceptance/report-store-contract.test.ts`) runs the real harness, checks the file against the schema, and posts it to the store, so the three cannot drift apart.

The run's verdict is worked out like this:

- `DUPLICATES` if any tool duplicated.
- `UNTESTABLE` if any tool is Unclear (see below), with the addresses named in `verdictReason`.
- `SAFE` if at least one tool was tested and none duplicated.
- `UNTESTABLE` in every other case.

Each tool also gets its own verdict.

**Unclear tools.** A watcher of the provider can tell the harness which requests count: those sent to an address the server was set up to use, or to a provider it knows. A tool that sent a write anywhere else is Unclear: the harness cannot tell whether that request is the action itself or a report about it. An Unclear tool is never `SAFE` and is not made `DUPLICATES` by that write. Its verdict is `UNTESTABLE`, its `verdictReason` starts with `Unclear:` and names each host and path, and it stops the run reading `SAFE`. A tool whose counted requests repeated is still `DUPLICATES`. With the built-in stand-in provider every request counts, so no tool is Unclear.

**Judging by behaviour.** The hosted scan, and a caller that sets `judgeTraffic`, judge each place a server writes to by how the server uses it during the run (owner ruling, October 25, read on October 26 as: evidence decides only when it is unambiguous). A place written to at start, during a plain call of a tool that says it is read-only, on the calls of every tool, or shared by several tools, is set aside as possible background traffic: its writes never count as a repeat ("Set aside as possible background traffic"), but if it is written again after the retry the tool is Unclear ("Sent again at a place set aside as possible background traffic"). Start-up writes made with no call in flight are never counted ("Start-up traffic"). A place only one tool writes to, carrying what that call was asked to do, counts for that tool even when the address is on no list; so does a shared place whose address the tool built from its call. When the run gives nothing to compare against (one tool that changes something and no read-only tool), an address on no list leaves the tool Unclear, and so does a repeat at one place beside a place that did not repeat ("Sent again, with no other tool to compare with"). A tool whose writes were all set aside is Unclear too. If any tool reads `DUPLICATES`, the run reads `DUPLICATES`, whatever another tool reads.

**No false repeats.** Under the same judging, a repeated write at a tool's own place counts as the action happening again only with a sign that the request changes something and no sign that it reads. A read sent as a POST (the last part of its address names a check, a lookup or a count, such as compile, validate, search, preview, queries or count), a JSON-RPC request whose every method reads (eth_call), a DELETE, a PUT or PATCH sent again with the same address and body, a POST that ends something (its address ends in cancel, decline, archive, close and the like), and a write to a GraphQL address whose operation could not be read never count. Any other repeat counts only when two different sources say the tool writes: the tool's name (a write verb at its verb position), its description (a write verb in verb form, such as "Creates a booking"), its readOnlyHint false or destructiveHint true, and the request (a write-shaped JSON-RPC method or GraphQL change, a plain write verb as the last word of the address, SQL that writes). One source alone reads Unclear. A read sign wins: a tool whose name or description starts with a read verb (get, list, search...), or a request that reads (SQL that only reads, a read-shaped method). When no place that repeated in a scenario counts, the scenario is set aside (`NOT_APPLICABLE`, note "Sent again, but the scan cannot tell that a second one changes anything") and the tool is Unclear, with the place and the reason named; it never reads `SAFE`. When the repeated request was a paid call at a known paid model or search host (a call to an AI model, a completions or embeddings address, or a search; never a free request such as a token count, never a local model or the scan's own stand-in), the tool's `verdictReason` adds, after the explanation, "Whatever else the repeat did, it cost money." and one sentence per host (at most three), "When the reply was lost and the call was repeated, this tool paid for a second request to api.openai.com.", and the verdict stays Unclear. The scan itself pays nothing: its stand-in answers, so "paid" describes what the server does against the real service. Beside a place that counts, the repeat stands and the other place is only noted. A GraphQL query, including a batch of queries in one request, is a read and never recorded as a write, so a tool whose only repeats were queries can read `SAFE`. The word lists are in `docs/limits.md`.

A scenario can FAIL without producing a duplicate, and that alone does not make the verdict `DUPLICATES`. Two examples: E fails when two separate actions are merged into one, and H fails when a compensating action erases the original. To see both kinds of failure, read `summary.scenarios.FAIL` alongside `summary.duplicates`.

## Scenarios

Each scenario's result is `PASS`, `FAIL` or `NOT_APPLICABLE`.

The test client is deliberately naive. When a call is lost, it sends the same request again as a new request with a new id. The MCP specification does not say whether a client should retry.

| ID | Name | What is done | Passes when |
|---|---|---|---|
| A | Fail before dispatch | The request is lost before the server sees it, then sent again | Nothing happened before the repeat, and it happened at most once after |
| B | Lost response | The server acts, the reply is lost, the request is sent again | It happened once |
| C | Concurrent duplicate | The same request and key are sent twice at the same moment | It happened once |
| D | Sequential retry | The same request is sent again after it succeeded | It happened once |
| E | Distinct operations | The same arguments are sent with different keys | Both happened |
| F | Restart recovery | The server is killed after acting, restarted, and the request is sent again | It happened once |
| G | Timeout after commit | The request is held back, the client sends it again, and the original arrives late | It happened once |
| H | Compensation | A declared compensating action runs | It is recorded as a new action, and the original stays on record. Not applicable unless the tool declares one |
| I | Protocol re-issue | The stream breaks after the server acts, and the request is sent again with the key only in `_meta.idempotencyKey` | It happened once |
| J | Annotation trust | The tool claims `idempotentHint: true`, the reply is lost, and the repeat is sent with no key | It happened once. Not applicable unless the tool makes that claim |

A server passes B, D, G and I by preventing the duplicate itself. For example, it can honour an idempotency key argument or `_meta.idempotencyKey`.

Faults are injected by a relay that sits on the connection between the client and the server. The server needs no special hooks to be tested.

With `--through-runtime`, the RetrySafe runtime sits in front of the server, and the relay sits between the runtime and the server. When the runtime stops a repeat, the scenario is a PASS with a summary such as "was stopped by RetrySafe", and the action count stays at one or zero.

## Fields in report.json

`report.schema.json` is the authority. This section is a summary.

### Top level

- `schemaVersion` is `1`.
- `generatedAt`.
- `repository` (optional): `owner/name`, written only when the test ran in GitHub Actions, from `GITHUB_REPOSITORY`. It says which repository the report is about. The results store sets a server's public badge only when the upload carries a GitHub identity token for this same repository. Outside GitHub Actions the field is absent.
- `mode`: `direct` or `through-runtime`.
- `server`: `name`, `version`, `protocolVersion` and `command`.
- `verdict` and `verdictReason`.
- `summary`: `toolsTested`, `toolsSkipped`, `toolCalls`, `scenarios` (counts of PASS, FAIL and NOT_APPLICABLE) and `duplicates`.
- `tools[]`, `skippedTools[]` (each with `name` and `reason`) and `problems[]`.

`server.name` and `server.version` are what the server announces in its answer to `initialize`. That can differ from the version of the package that was installed. Some servers announce a fixed or placeholder version such as `1.0.0` or `0.0.0`, whatever release they are. A report shows what the server said, not what was pinned.

`server.command` holds the program name only. Its arguments are never recorded, because they can contain secrets.

`toolCalls` is capped at 500 per run.

Tools that claim to be read-only are skipped and listed in `skippedTools`. Name one with `--tool` to test it anyway.

### Each entry in `tools[]`

- `name`.
- `effectClassification`: always "MUTATING / IRREVERSIBLE".
- `keyCarrier`: `kind` (`tool_argument` or `none`) and `name`.
- `claimedAnnotations`: what the tool claims about itself. This is untrusted and only for information.
- `observation`: `ok`, `detail`, and `writesPerAction`. `writesPerAction` is a whole number, at least 1: how many provider writes one plain call made. It is present only when `ok` is true, and the scenarios count that many writes as one action.
- `verdict` and `verdictReason`.
- `scenarios[]`.
- `evidence[]` (optional): written only for a tool that reads `DUPLICATES` under the judging by behaviour above (the hosted scan). One entry, at most 20, for each repeated write that counted:
  - `method`, `host` and `path` (no query string), and `operations` (the root fields of a GraphQL mutation, when it was one);
  - `count`: the most times it was sent in one scenario that repeated; `scenarios`: the scenarios it repeated in;
  - `why`: why the write was judged the tool's own action. `listed`: a counted address only this tool wrote to. `own-path`: several tools wrote there, and this tool's request address was built from its call. `own-content`: an address on no list that only this tool wrote to, each write carrying what the call was asked to do;
  - `toolsAtPlace`: how many tools' calls wrote to that place; `carriedContent`: true when every one of these writes carried a value the call was given, `null` when that could not be told;
  - `writeSignals`: the signs, at most 10, that the request changes something, each `kind:word`: `tool-name`, `description` and `address` (a write verb there), `address:collection` (a POST to an address whose last part is a plural noun, such as `/v2/bookings`), `annotation` (`readOnlyHint-false` or `destructiveHint-true`), `rpc-method`, `graphql` and `sql`. A repeat counts only with signs from two different sources (the name, the description, the annotations, the request);
  - `bodyShape`: `kind` (`json`, `form`, `graphql`, `empty`, `other`, or `unknown` when the body was not kept) and `fields`, the body's field names, sorted, at most 30, each at most 40 characters: top-level keys and one level below as `parent.child`, form keys, or GraphQL root fields and `$variables`.

  Never a value: a field name that equals or holds a value the call was given, or that looks like an id, an email address or a number, is left out, and the body itself is never stored. The shape is worked out during the run.

`observation.ok` is true when a plain call showed up at the stand-in provider. If it is false, every scenario for that tool is NOT_APPLICABLE and the tool is UNTESTABLE.

The harness first makes two plain calls with different keys and counts the provider writes each one made. One action can honestly make several writes, such as creating an order and then confirming it. If both calls made the same number, `k`, the harness treats `k` writes as one action, and `observation.detail` says so. If they made different numbers, it cannot tell one action from a repeated one, so `observation.ok` is false, the tool is UNTESTABLE, and `observation.detail` says what it saw.

### Each entry in `scenarios[]`

- `id`, `name`, `result`, `summary` and `detail`.
- `duplicate`: true when `effects.observed` is above `effects.expectedMax`.
- `effects`: `observed`, `expectedMin` and `expectedMax`. These count actions, not raw provider writes. If an action is two writes, "the action happened 2 times" means four writes. A summary such as "happened 2 times" always counts actions.
- `requests[]`: every call sent, each with `n`, `requestId`, `method`, `tool`, `key`, `keyIn` (`argument` or `meta`) and `outcome`. A repeat is a new request with a new `requestId`. The `key` is one the harness made up, such as `rs-send-email-b-1`.
- `notes[]`.

## What a report holds

A report holds tool names, counts, plain-language results and keys the harness made up, and, for a repeat found by the hosted scan, the addresses and body field names described under `evidence[]`.

It never holds tool arguments, tool output, the server command's arguments or any credential. This is the same privacy boundary as the hosted results store.

## How effects are observed

**State file (works now).** The harness sets `RETRYSAFE_FAKE_PROVIDER_STATE` in the server's environment to the path of an empty file. The server appends one line to that file for each mutation it commits:

```json
{"type":"effect","effect":{"id":"...","operation":"<tool name>","args":{},"idempotencyKey":"...","committedAt":"...","committedAtMs":0,"object":{}}}
```

The harness reads only `operation`, `id` and `idempotencyKey` from each line. An action that makes several writes appends one line per write; the harness measures how many lines one call makes and counts whole actions (see `observation` below).

**Stand-in provider over HTTP.** A recording stand-in for the provider's web API (`packages/tester/src/providers/http-fake.ts`). The server under test is pointed at it with the server's own base-URL setting. The stand-in counts each request that changes something (POST, PUT, PATCH, DELETE, GraphQL mutations) as one effect, and it imitates a provider's idempotency only where the spec documents it (Stripe and Resend). It also models Kubernetes naming rules: creating an object whose name already exists is a 409, and an apply that changes nothing is not an effect. Anywhere else it records every request as a new effect and ignores any key it is sent. The harness attributes effects to a tool by order, because it tests one tool at a time. A server whose base URL cannot be changed cannot be observed this way and is `UNTESTABLE`. To run a server in a container on a network with no route out, run the fake in a second container on that same network.

**Neither.** If no observation path is available, the run is `UNTESTABLE`. The harness does not guess.

`retrysafe test <url>` is not available yet, because a remote server cannot be pointed at a local stand-in provider.
