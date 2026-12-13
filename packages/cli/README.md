# retrysafe

Stop AI agents from repeating real-world actions blindly.

When an agent asks a tool to refund a customer and the reply gets lost, most agents try again. If the first request had gone through, the customer is refunded twice. RetrySafe tests for that, and protects against it.

## Use it

You need Node 22 or newer. Nothing to install first:

```sh
npx @retrysafe/cli test -- node my-server.js
```

Everything after `--` is the command that starts your MCP server over stdio. RetrySafe loses replies on purpose, sends the request again, counts what really happened on a stand-in provider, and writes `report.json`, `report.md` and `badge.svg` to `./retrysafe-report`. The exit code is 0 if nothing was repeated and 1 if an action happened more than once.

To protect a server your agent already uses, put RetrySafe in front of it:

```sh
npx @retrysafe/cli run -- node my-server.js
```

Actions that change something are written down before they go out. If a reply is lost, the action is not run a second time until it is known whether the first one happened.

```sh
npx @retrysafe/cli --help
```

lists every command: `test`, `run`, `ops list`, `ops resolve`, `history upload` and `profile validate`.

## Send your history to your team (optional)

If your team has hosted history, `retrysafe history upload` sends your finished actions to it, so the team can see what ended up uncertain. Nothing is sent unless you run this command. Protecting your actions on your own machine never needs it.

```sh
RETRYSAFE_TEAM_KEY=... npx @retrysafe/cli history upload
```

Look first, without a key:

```sh
npx @retrysafe/cli history upload --dry-run
```

A dry run prints how many records would be sent and every record's fields, and sends nothing.

What is sent, for each finished action, and nothing more:

- a hash of the operation ID (the ID itself stays on your machine);
- the tool name;
- how it ended (for example confirmed, failed safely, or still uncertain);
- the times it was created and last changed;
- the user name of whoever settled it by hand on that machine, if anyone did.

Inside GitHub Actions it also adds the repository name, run number and commit, so the run shows in your CI history. `--no-ci` leaves that out and `--no-settled-by` leaves out the user name.

What is never sent: tool arguments, the provider's answer, the receipt the provider gave, your notes, the server's name, secrets, or any customer data. The hosted side refuses an upload that holds any other field. Actions that have not ended yet are left for a later run. Running the command twice counts nothing twice.

The key is read from the `RETRYSAFE_TEAM_KEY` environment variable only, never from an option, so it stays out of your shell history and CI logs. It is never printed. Without it the command sends nothing and exits with an error.

Options: `--ledger <file>` (repeatable; default is every ledger in your RetrySafe folder), `--since-days <n>` (default 90), `--no-settled-by`, `--no-ci`, `--dry-run`, and `--site <address>`.

## Try it without a server of your own

`@retrysafe/tester` ships a fake MCP server that needs no key and charges nothing:

```sh
npm install @retrysafe/cli @retrysafe/tester
npx @retrysafe/cli test -- npx retrysafe-fake-server
```

## More

Full documentation, limits and the specification are in the [repository](https://github.com/retrysafe/retrysafe). Problems and questions: hello@retrysafe.com.

Apache-2.0.
