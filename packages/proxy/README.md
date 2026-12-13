# @retrysafe/proxy

The wrapper that sits between an AI agent and an MCP server. It passes everything through unchanged, except for actions that change something in the real world. Those are written down before they go out. If a reply is lost and the agent asks again, the action is not run a second time until it is known whether the first one happened.

It works with servers started over stdio and with servers at a web address (streamable HTTP).

Most people use it through the [`@retrysafe/cli`](https://www.npmjs.com/package/@retrysafe/cli) command (`npx @retrysafe/cli run -- node my-server.js`). Use this package if you want to embed the wrapper in your own program.

## Install

Needs Node 22 or newer.

```sh
npm install @retrysafe/proxy
```

## More

Documentation and source: [github.com/retrysafe/retrysafe](https://github.com/retrysafe/retrysafe). Contact: hello@retrysafe.com.

Apache-2.0.
