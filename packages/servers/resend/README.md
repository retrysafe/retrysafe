# retrysafe-resend

A Resend email server for AI agents that cannot send the same email twice by accident.

If an agent sends an email and the reply gets lost, a normal server leaves the agent to guess. A blind retry can send the email a second time. This server writes down every send before it happens. If a reply is lost, it asks Resend what happened before it does anything else.

## Use it

Set your Resend API key (use a test key while you try it) and start the server on stdio:

```
pnpm build
RESEND_API_KEY=re_... node packages/servers/resend/dist/bin.js
```

Point your MCP client at that command. The package is not published yet. Once it is, install it with `npm install -g @retrysafe/server-resend` (needs Node 22 or newer) and the command is `retrysafe-resend`; the profiles it needs come with the package.

| Setting | What it does | Default |
| --- | --- | --- |
| `RESEND_API_KEY` | Your Resend key. Required. Never printed or logged. | none |
| `RESEND_BASE_URL` | Where Resend lives. Change it to test against a fake. | `https://api.resend.com` |
| `RETRYSAFE_LEDGER` | The file where sends are recorded. | `retrysafe-resend.db` in `$XDG_STATE_HOME/retrysafe`, else `~/.retrysafe` |
| `RETRYSAFE_HTTP_TIMEOUT_MS` | How long to wait for Resend. | 30000 |

The default record does not depend on the folder the server starts in. Only one server can use a record at a time: a second one on the same file refuses to start and says which process holds it.

## Tools

- `send-email`: send an email (`from`, `to`, `subject`, `text` and/or `html`, optional `operation_id`).
- `list-emails`: recent emails, newest first.
- `get-email`: one email by id.

## Retrying safely

`operation_id` names one email. Use the same `operation_id`, with exactly the same email, to retry it. Use a new one only for a separate email. If you leave it out on the first try, the server makes one and gives it back in the result; send that same one on every retry. Sending the same `operation_id` with a different email is refused, and the refusal says to send the earlier email again with the same `operation_id`.

One rule covers every place an operation ID can be given: the `operation_id` argument, `_meta["com.retrysafe/operation"].id`, or `_meta.idempotencyKey`. If two places hold different values, or a value is not text, or not 1 to 255 visible characters with no spaces, the call is refused and nothing is sent. Every such refusal says to send the operation ID that was used before for this action, as text, with exactly the earlier details, and prints the `retrysafe ops list` command that finds it. A client that sets a new `_meta.idempotencyKey` on every request and also sends an `operation_id` is refused on every call, because the two differ and the server will not pick one. Such a client gets this server's retry protection only when it keeps one `idempotencyKey` for one email, the same on every retry, or sends no `idempotencyKey` of its own.

This server declares its carrier. In `tools/list`, `send-email` carries `_meta["com.retrysafe/carrier"]: "arg:operation_id"`. A server's word about itself is not trusted, so a `retrysafe run` in front of this server uses it only to read the agent's operation ID from that argument, and prints one line saying so.

Behind the plain wrap command, a lost reply is not recovered by itself. `retrysafe run -- retrysafe-resend`, with or without `--profile send-email=<file>`, leaves a lost email uncertain, and every retry, even with the same ID, is blocked with nothing sent, until a person checks with Resend and runs `retrysafe ops resolve`. Automatic recovery needs both the profile and your own carrier setting: `--profile send-email=profiles/resend/emails.send.yaml:carrier=arg:operation_id`. Then a lost reply is recovered by sending the same email again with the same key, inside Resend's key memory.

RetrySafe fixes how it reads each tool's calls and keeps that in its record, across restarts. If the agent lists the tools first, the declaration is read and kept. If the agent calls `send-email` before any listing, RetrySafe reads it with no ID argument until the first listing, which then adopts the declaration. Until then, an `operation_id` argument next to the runtime's own ID in `_meta` is refused by this server as two different IDs, with nothing sent. If one of those early calls is still unsettled at the listing (its reply was lost), RetrySafe keeps reading with no ID argument until it is settled, so its retry is recognised, and prints a warning with the `retrysafe ops list` and `retrysafe ops resolve` commands. Give the same ID in both places in the meantime. Setting `carrier=arg:operation_id` replaces what was kept, once every earlier call of the tool is settled.

`:carrier=none` in front of this server means the runtime ignores the declaration and always puts its own ID in `_meta`. An ID given only as the `operation_id` argument is then refused as two different IDs, because the runtime's key is a second ID. Give the same ID in `_meta` as well, or do not use `none` in front of this server.

When a reply is lost, the server:

1. Sends the same request again with the same key. Resend keeps a key for 24 hours, but this server stops replaying one hour before that, as a safety margin against a clock that is slightly wrong. So recovery by replay works for about 23 hours after the first try. You get the original email id back.
2. If that is not possible (for example after those 23 hours), it stops and says so. The result is an error with the code `retrysafe.uncertain` and plain next steps. It never sends a second email on a guess, and it does not promise to check again: a person should check with Resend and record what they found with `retrysafe ops resolve`.

The server does not search Resend's recent list for the email. That list cannot be filtered, and another email with the same recipient and subject, sent by someone else, would look like yours. A wrong "not sure" is better than a wrong "sent".

Each email carries its operation ID as the Resend tag `retrysafe_operation`, when the ID fits Resend's tag rules (letters, numbers, underscores and dashes). The tag shows when you read the email back with `get-email`. It is there so a later version can confirm an email by reading it; this version does not use it for recovery.

## Developing

The profile that drives this server is `profiles/resend/emails.send.yaml`. The tests run the real server as a child process against a fake Resend API; they make no network calls. `RETRYSAFE_PROFILES_DIR` can point at a different profiles folder.
