# @retrysafe/tester

The test harness behind `retrysafe test`. It starts an MCP server, loses replies on purpose, sends requests again, and counts on a fake provider whether any action happened more than once. It writes a report and a badge.

It also ships a fake MCP server, `retrysafe-fake-server`, that needs no key and charges nothing. Use it to see what a report looks like.

Most people use this through the [`@retrysafe/cli`](https://www.npmjs.com/package/@retrysafe/cli) command:

```sh
npm install @retrysafe/cli @retrysafe/tester
npx @retrysafe/cli test -- npx retrysafe-fake-server
```

Use this package directly if you want to run the checks from your own test code.

## Install

Needs Node 22 or newer.

```sh
npm install @retrysafe/tester
```

## More

Documentation and source: [github.com/retrysafe/retrysafe](https://github.com/retrysafe/retrysafe). Contact: hello@retrysafe.com.

Apache-2.0.
