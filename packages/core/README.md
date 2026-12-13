# @retrysafe/core

The part of RetrySafe that remembers what an agent tried to do. It gives every action a name, writes it down on disk before it is sent, and tracks what is known about it: sent, confirmed, failed, or "may or may not have happened".

Most people use RetrySafe through the [`@retrysafe/cli`](https://www.npmjs.com/package/@retrysafe/cli) command. Use this package if you are building your own server or wrapper and want the same record and the same rules.

## What is in it

- Operation IDs: a stable name for one action, so a retry can be told apart from a new action.
- A local record (SQLite, one file) that is written and flushed before anything is sent.
- The rules for what may be sent again, and what must be checked with the provider first.
- A checker that asks the provider what happened after a lost reply.

The record stays on your machine. Secrets, request details and replies are never sent anywhere.

## Install

Needs Node 22 or newer.

```sh
npm install @retrysafe/core
```

It uses `better-sqlite3`, which downloads a prebuilt binary for most systems.

## More

Documentation and source: [github.com/retrysafe/retrysafe](https://github.com/retrysafe/retrysafe). Contact: hello@retrysafe.com.

Apache-2.0.
