# RetrySafe GitHub Action

Runs `retrysafe test` against an MCP server in your repository. It starts your server, loses replies on purpose, sends the request again, and counts what really happened on a fake provider. If an action happened more than once, the step fails.

RetrySafe is not published to npm yet, so the action has no package to download. It fails closed: **`cli-path` is required.** Build the command line from this repository and point the action at it (see "Using it before the release"). Without `cli-path` the action stops at once with an error, runs nothing, and the step ends with `ERROR`. It never runs a package from npm by name, because the project does not hold that name yet.

## Usage

```yaml
name: RetrySafe

on: [push, pull_request]

jobs:
  retrysafe:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci && npm run build

      # RetrySafe's own command line, built from a checkout of its repository (not on npm yet).
      # Replace YOUR-ORG/YOUR-RETRYSAFE-CHECKOUT with a repository you can read that holds the
      # RetrySafe source: a fork, or a mirror of the release once it is public. The project's own
      # repository is private until the release, so it cannot be checked out from outside yet.
      - uses: actions/checkout@v4
        with:
          repository: YOUR-ORG/YOUR-RETRYSAFE-CHECKOUT
          path: .retrysafe
      - uses: pnpm/action-setup@v4
        with:
          version: 11.5.2
          package_json_file: .retrysafe/package.json
      - run: pnpm --dir .retrysafe install --frozen-lockfile && pnpm --dir .retrysafe build

      - name: Check my server for duplicate actions
        uses: retrysafe/retrysafe/action@main
        with:
          command: node build/server.js
          cli-path: .retrysafe/packages/cli/dist/bin.js
          tool: create_refund
          args: '{"charge": "ch_test_1", "amount": 500}'
```

`retrysafe/retrysafe/action@main` is the planned address. The repository is not public yet.

The action finishes in four steps:

1. It sets up Node 22.
2. It runs `retrysafe test` with your server command.
3. It uploads the report folder as a workflow artifact and adds `report.md` to the job summary.
4. It passes or fails the step from the result.

## Inputs

| Input | Required | Default | What it does |
|---|---|---|---|
| `command` | yes | | The command that starts your MCP server over stdio. It is split on spaces, so move arguments that contain spaces into a script. |
| `tool` | no | every tool that changes something | Test only this tool. |
| `args` | no | | Arguments for `tool`, as a JSON object. Only used together with `tool`. |
| `env` | no | | Environment variables to give your server, one `NAME=VALUE` per line. Your server does not get the job's environment (see below). |
| `pass-env` | no | | Names of variables to copy from the job's environment to your server, one per line. |
| `http-fake` | no | | Watch the server through the web-API fake of `stripe`, `resend`, `github`, `kubernetes`, `shopify` or `generic`. Write `{fake-url}` in an `env` value to give the server the fake's address. |
| `profile` | no | | Effect Profiles that say where a tool takes its key, one `tool=file[:carrier=meta\|arg:<name>\|none]` per line. |
| `through-runtime` | no | `false` | Set to `true` to run the same checks with the RetrySafe runtime in front of your server. |
| `out` | no | `retrysafe-report` | Folder for `report.json`, `report.md` and `badge.svg`, relative to the workspace. |
| `artifact-name` | no | `retrysafe-report` | Name of the uploaded artifact. Change it when you use the action more than once in a workflow. |
| `fail-on-untestable` | no | `false` | Set to `true` to fail the step when the server could not be tested. |
| `upload` | no | `false` | Set to `true` to send `report.json` to the RetrySafe results store, signed with the job's GitHub identity token. Off by default. See "Publishing a badge". |
| `store-url` | no | `https://retrysafe.com` | The results store to send the report to. Used only with `upload`. Must start with `https://`. |
| `audience` | no | the origin of `store-url` | The audience the identity token is made for. It must equal the audience the store is set up with. You do not need to set it for the official store. |
| `history-upload` | no | `false` | Set to `true` to run `retrysafe history upload` after the test and send your finished actions to your team's hosted history. Off by default. See "Sending history". |
| `team-key` | no | | Your team key, from a repository secret: `${{ secrets.RETRYSAFE_TEAM_KEY }}`. Used only with `history-upload`. If it is empty, nothing is sent. |
| `history-ledger` | no | every ledger on the runner | Ledger files to send, one path per line. Used only with `history-upload`. |
| `history-site` | no | `https://retrysafe.com` | Where the hosted history is. Used only with `history-upload`. Must start with `https://`. |
| `history-ci-marker` | no | `true` | Used only with `history-upload`. Inside GitHub Actions the upload adds a CI marker to each record: the repository, the run number and the commit. Set it to `false` to leave the marker out (the action passes `--no-ci` to the command). Any value other than `true` also leaves it out. |
| `cli-path` | **yes** | | Path to a built `bin.js`. The action runs `node <cli-path>`. There is no default and no download: without it the step ends with `ERROR`. |

## Outputs

| Output | What it holds |
|---|---|
| `verdict` | `SAFE`, `DUPLICATES`, `UNTESTABLE` or `ERROR`. |
| `report-path` | The folder the report was written to. |

## Publishing a badge

Nothing is uploaded unless you set `upload: true`. When you do, the action sends `report.json` to the results store with a GitHub identity token, and the store gives your server's public badge to the latest report signed this way.

```yaml
jobs:
  retrysafe:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write   # lets this job ask GitHub for an identity token
    steps:
      # ... checkout and build as above ...
      - uses: retrysafe/retrysafe/action@main
        with:
          command: node build/server.js
          cli-path: .retrysafe/packages/cli/dist/bin.js
          upload: true
```

How it works:

- The job needs `permissions: id-token: write`. Without it, GitHub gives the job no token and the action uploads nothing (it prints a warning). Workflows triggered from forks do not get the permission either.
- The report names the repository it was made in (`repository`, taken from `GITHUB_REPOSITORY`). The store checks GitHub's signature on the token, that the token is for the store, that it has not expired, and that the token's repository is the same one the report names.
- The first signed upload for a server name ties that name to the repository. After that, only that repository's signed uploads set the badge. A signed upload from another repository is stored but marked unverified.
- Anyone can still upload a report without a signature. It is stored and shown on the report page marked "Unverified: anyone can upload a report under any name", and it never changes the badge. Until a signed upload arrives, the badge reads "not verified".
- The token is asked for with the audience of the store (the origin of `store-url`), so a token sent to one store cannot be used at another. It is masked in the log and is not stored. The store keeps the repository name, the workflow ref and the run id from it, and nothing else.
- A failed upload never fails the job. The test verdict decides that.

A maintainer who controls the repository can still upload any result for their own server. The signature proves where the report came from, not that the test was run honestly. See [docs/limits.md](../docs/limits.md).

## Sending history

Nothing is sent unless you set `history-upload: true` and pass a team key. It is for teams with hosted history; the test and the runtime protect your actions without it.

```yaml
      - uses: retrysafe/retrysafe/action@main
        with:
          command: node build/server.js
          cli-path: .retrysafe/packages/cli/dist/bin.js
          history-upload: true
          team-key: ${{ secrets.RETRYSAFE_TEAM_KEY }}
          # history-ci-marker: false   # leave out the repository, run number and commit
```

How it works:

- After the test, the action runs `retrysafe history upload`. The key goes to it in the environment variable `RETRYSAFE_TEAM_KEY`, never as an option, and it is masked in the log and never printed.
- With `history-upload` off, or with an empty `team-key`, the step sends nothing. The second case prints a warning.
- Each finished action is sent as five things and nothing else: a hash of its operation ID (the ID itself stays on the runner), the tool name, how it ended, the times, and who settled it by hand, if anyone did. Inside GitHub Actions, the repository, run number and commit are added as a CI marker so the run shows in your CI history; set `history-ci-marker: false` to leave the marker out. Never tool arguments, the provider's answer, notes or any customer data.
- It reads the ledgers on the runner. A ledger exists there only if something earlier in the job ran your server through `retrysafe run`. Name ledger files in `history-ledger` if they are not in the default folder.
- To see exactly what would be sent first, run `retrysafe history upload --dry-run` on your own machine. It prints every record and sends nothing.
- A failed upload never fails the job. The test verdict decides that.

## What passes and what fails

| Result | Meaning | The step |
|---|---|---|
| `SAFE` | At least one tool was tested and none repeated its action after a lost reply. | Passes. |
| `DUPLICATES` | At least one action happened more than once. | Fails. |
| `UNTESTABLE` | There was nothing to test, the server would not start, or there was no way to see what it did. | Passes with a warning. Fails if `fail-on-untestable` is `true`. |
| `ERROR` | RetrySafe stopped before it had a result: `cli-path` missing, the command line was wrong, a live-looking key was refused (exit code 2), or RetrySafe hit an internal error (exit code 4). | Fails. |

Before each run the action deletes `report.json`, `report.md` and `badge.svg` from the output folder, so a report left over from an earlier run is never read as this run's result.

The report folder is uploaded in every case, so you can read why a step failed. The report holds tool names, counts, plain-language results and keys the harness made up. It never holds tool arguments, tool output, the server command's arguments or any credential.

## What environment your server gets

Your server does not get the job's environment. It gets `PATH`, `USER`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, `SHELL` and `TERM`, the variables the harness sets, and what you list in `env` and `pass-env`.

It does not get the runner's home folder either. `HOME` is a fresh empty folder, deleted after the run, because credential files live there (`~/.aws/credentials`, `~/.kube/config`, `~/.npmrc`, `~/.config/gh`, `~/.docker/config.json`). `npm_config_cache`, `UV_CACHE_DIR` and `PIP_CACHE_DIR` tell `npx`, `uvx` and `pip` where the runner's package caches are, and nothing else is passed: your `.npmrc` is never read. If your server needs a folder that normally lives in the home folder (pyenv, rbenv, asdf, uv, Volta), pass it on purpose with `pass-env`. The action has no input for the real home folder. It is not a sandbox: a server that looks the home folder up by another route can still find it.

A value that looks like a live provider key is refused before anything starts, and the step ends with `ERROR` (exit code 2). The shapes: Stripe `sk_live_`, `rk_live_`, `pk_live_`; an AWS access key id next to anything that looks like its secret, wherever each is given (an id in `command` with the secret in `env` is refused, and the reverse); GitHub `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`; Slack `xoxb-`, `xoxp-`, `xoxa-`, `xoxr-`, `xoxs-`, `xoxe-`, `xoxc-`, `xoxd-`, `xapp-`; GitLab `glpat-`, `gloas-`, `gldt-`, `glrt-`, `glrtr-`, `glcbt-`, `glptt-`, `glft-`, `glimt-`, `glagent-`, `glwt-`, `glsoat-`, `glffct-`; npm `npm_` followed by 36 characters; DigitalOcean `dop_v1_`, `doo_v1_`, `dor_v1_`; Notion `ntn_`; Sentry `sntrys_`, `sntryu_`; Neon `napi_`; Supabase `sbp_`; Grafana service accounts `glsa_` (the last group each followed by at least 16 more characters). None of those providers has a test token, so any token of those shapes is live. The check covers the `env` and `pass-env` values, every string anywhere in the `args` input (the refusal names the JSON path, such as `args.api_key`), and the `command` input, word by word: `--api-key=KEY`, `--api-key KEY`, `Authorization: Bearer KEY` (which the action splits into words), a URL with the key in its query or as its password, and percent-encoded or `Basic`-header forms. The refusal names the position of the word in the command (the command itself is word 1) and never prints the key. In particular, do not pass `${{ github.token }}` or `GITHUB_TOKEN` to the server under test: it is a `ghs_` token and is refused. Keys with no recognisable shape, such as a Resend key, cannot be told apart, so the run goes ahead and `retrysafe test` prints a warning (for a key in `env` or `pass-env`; none for one in `command` or `args`). Use test keys and point the server at a fake.

GitHub prints a step's inputs in the job log, and masks only values it knows as secrets. A live key typed straight into the workflow file is in the file and in that log before RetrySafe sees it. Keep keys out of `command`, and never write one into a workflow; use `${{ secrets.NAME }}` for anything that must be passed.

The server runs in the job's working folder. A `.env` file there is not hidden: a server that loads it gets the keys in it, live ones included. The runner's keychain, and git settings in that folder, are not hidden either. Do not leave a `.env` with live keys in the checkout. See [docs/limits.md](../docs/limits.md).

## Using it before the release

Build the command line in the job, then pass its path:

```yaml
      - uses: pnpm/action-setup@v4
      - run: pnpm install --frozen-lockfile && pnpm build

      - uses: ./action
        with:
          command: node packages/tester/dist/fake-server-bin.js --config action/fixtures/fake-server-honours-keys.json
          cli-path: packages/cli/dist/bin.js
```

This is how RetrySafe's own CI runs it, against a fake server set to honour idempotency keys. The expected result is `SAFE`. CI also runs the hardened Stripe and Resend servers through the web-API fake, with no network and made-up keys:

```yaml
      - uses: ./action
        with:
          command: node packages/servers/stripe/dist/bin.js
          tool: create-refund
          args: '{"charge": "ch_test_1", "amount": 500}'
          http-fake: stripe
          env: |
            STRIPE_SECRET_KEY=sk_test_0000000000000000
            STRIPE_BASE_URL={fake-url}
            RETRYSAFE_LEDGER=${{ runner.temp }}/ledger.db
          cli-path: packages/cli/dist/bin.js
```

## Limits

- Only servers that start from a command over stdio can be tested. `retrysafe test <url>` is not available yet.
- The action observes what a server does through a fake provider. Your server has to write its effects to the state file that the harness names in `RETRYSAFE_FAKE_PROVIDER_STATE`, or be pointed at the web-API fake with `http-fake`. See [docs/report-format.md](../docs/report-format.md) for the details. A server that does neither comes back `UNTESTABLE`. RetrySafe does not guess.

Questions: hello@retrysafe.com
