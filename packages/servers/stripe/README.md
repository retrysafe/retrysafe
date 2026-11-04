# retrysafe-stripe

A Stripe test-mode server for AI agents that cannot refund or charge twice by accident.

If an agent makes a refund and the reply gets lost, a normal server leaves the agent to guess. A blind retry can refund twice. This server writes down every action before it happens. If a reply is lost, it asks Stripe what happened before it does anything else.

## Use it

Set a Stripe test key and start the server on stdio:

```
pnpm build
STRIPE_SECRET_KEY=sk_test_... node packages/servers/stripe/dist/bin.js
```

Point your MCP client at that command. The package is not published yet. Once it is, install it with `npm install -g @retrysafe/server-stripe` (needs Node 22 or newer) and the command is `retrysafe-stripe`; the profiles it needs come with the package.

This server starts only with a key that begins with `sk_test_` or `rk_test_`, written exactly so. Any other key is refused, including live keys and upper-case variants. It is for test mode only. It never prints the key.

| Setting | What it does | Default |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | A Stripe test key. Required. | none |
| `STRIPE_BASE_URL` | Where Stripe lives. Change it to test against a fake. | `https://api.stripe.com` |
| `RETRYSAFE_LEDGER` | The file where actions are recorded. | `retrysafe-stripe.db` in `$XDG_STATE_HOME/retrysafe`, else `~/.retrysafe` |
| `RETRYSAFE_HTTP_TIMEOUT_MS` | How long to wait for Stripe. | 30000 |

The default record does not depend on the folder the server starts in. Only one server can use a record at a time: a second one on the same file refuses to start and says which process holds it.

## Tools

- `create-refund`: refund a charge or payment intent. An operation ID is required. A refund without one is refused.
- `create-payment-intent`: `amount`, `currency`, optional `customer`, optional `operation_id`.
- `create-customer`: `email`, `name`, optional `operation_id`.
- `get-refund`: one refund by id.
- `list-events`: recent events, optionally of one type. Read-only; the server does not use it to decide anything.

## Retrying safely

`operation_id` names one action. Use the same `operation_id`, with exactly the same details, to retry the same action. Use a new one only for a separate action. Sending the same `operation_id` with different details (a different amount, say) is refused, and the refusal says to send the earlier details again with the same `operation_id`. For payment intents and customers, an `operation_id` you leave out on the first try is made for you and returned in the result; send that same one on every retry.

One rule covers every place an operation ID can be given. It can come from the `operation_id` argument, from `_meta["com.retrysafe/operation"].id`, or from `_meta.idempotencyKey`. Give it in one place or in several, but if two places hold different values the call is refused and nothing is sent; a value that is not text, or not 1 to 255 visible characters with no spaces, is refused the same way. Every refusal says the same thing: send the operation ID that was used before for this action, as text, with exactly the earlier details, and it prints the `retrysafe ops list` command that finds it. The ID is never picked for you from among several.

A client that sets a new `_meta.idempotencyKey` on every request and also sends an `operation_id` is refused on every call, because the two differ and the server will not pick one. Nothing is sent. Such a client gets this server's retry protection only when it keeps one `idempotencyKey` for one refund, the same on every retry, or when it sends no `idempotencyKey` of its own.

A refund sent with no operation ID is refused, and nothing is sent. If you sent that refund before and left the ID out on the retry, the refusal tells you to send it again with the ID you used then and the same details, and prints the `retrysafe ops list` command, pointed at this server's own record, to find it. Only for a refund you have never asked for before does it say to choose a new operation ID and use it on every retry.

This server declares its carrier. In `tools/list`, every tool that changes something (`create-refund`, `create-payment-intent`, `create-customer`) carries `_meta["com.retrysafe/carrier"]: "arg:operation_id"`. A server's word about itself is not trusted, so a `retrysafe run` in front of this server uses the declaration only to read the agent's operation ID from that argument, and prints one line saying so. An agent that only fills in tool arguments can then send `operation_id`, and RetrySafe recognises a repeat of the same refund by that ID.

Behind the plain wrap command, a lost reply is not recovered by itself. `retrysafe run -- retrysafe-stripe`, with or without `--profile create-refund=<file>`, leaves a lost refund uncertain, and every retry, even with the same ID, is blocked with nothing sent, until a person checks with Stripe and runs `retrysafe ops resolve`. Automatic recovery needs both the profile and your own carrier setting: `--profile create-refund=profiles/stripe/refunds.create.yaml:carrier=arg:operation_id`. Then a lost reply is recovered by sending the same refund again with the same key, inside Stripe's key memory.

RetrySafe fixes how it reads each tool's calls and keeps that in its record, across restarts. If the agent lists the tools first, the declaration is read and kept. If the agent calls a tool before any listing, RetrySafe reads that tool with no ID argument until the first listing, which then adopts the declaration. Until then, an `operation_id` argument next to the runtime's own ID in `_meta` is refused by this server as two different IDs, with nothing sent. If one of those early calls is still unsettled at the listing (its reply was lost), RetrySafe keeps reading with no ID argument until it is settled, so its retry is recognised, and prints a warning with the `retrysafe ops list` and `retrysafe ops resolve` commands. Give the same ID in both places in the meantime. Setting `carrier=arg:operation_id` replaces what was kept, once every earlier call of the tool is settled.

`:carrier=none` in front of this server means the runtime ignores the declaration and always puts its own ID in `_meta`. An ID given only as the `operation_id` argument is then refused as two different IDs, because the runtime's key is a second ID. Give the same ID in `_meta` as well, or do not use `none` in front of this server.

`operation_id` is required for a refund. This server sends it to Stripe as the `Idempotency-Key` header. A retry with the same `operation_id` and exactly the same details gets the original refund back, not a second one. The same `operation_id` with different details is refused as a conflict, and no second refund is made.

When a reply is lost, the server:

1. Sends the same request again with the same key. Stripe keeps a key for 24 hours, but this server stops replaying one hour before that, as a safety margin against a clock that is slightly wrong. So recovery by replay works for about 23 hours after the first try. You get the original object back, and `idempotent_replayed: true` in the result shows Stripe recognised it.
2. If that is not possible (for example after those 23 hours), it stops and says so. It does not promise to check again: a person should check with Stripe and record what they found with `retrysafe ops resolve`. The result is an error with the code `retrysafe.uncertain` and plain next steps. It never repeats the action on a guess.

That is all the recovery there is. The server does not read Stripe's events to look for the action. Stripe records the key on the event for an action, and the profiles list that as something Stripe can do, but the server leaves it alone. An event with the same key can belong to another request in the same account, and matching on the charge and amount cannot tell a full refund from a partial one. A wrong "uncertain" costs a person a look. An unsent refund reported as done costs money. The cost of leaving it out is that a lost refund stays uncertain once the 23 hours have passed, until a person resolves it. `list-events` is still there as a read-only tool for that check.

If Stripe answers a replay by saying the key was used with different details, the result is `idempotency_key_conflict`.

Error text from Stripe is never passed on. Replies and the record carry our own words and Stripe's error type and code, because Stripe's message text can repeat a secret.

A Stripe `500` is treated as unknown, not as "it failed", because Stripe replays a stored `500` as a `500`.

## Developing

The profiles that drive this server are `profiles/stripe/refunds.create.yaml` and `profiles/stripe/payment_intents.create.yaml`. Customers have no profile of their own yet, so `create-customer` uses the payment-intent profile. The tests run the real server as a child process against a fake Stripe API; they make no network calls. `RETRYSAFE_PROFILES_DIR` can point at a different profiles folder.
