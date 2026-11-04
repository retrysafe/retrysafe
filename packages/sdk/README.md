# @retrysafe/sdk

A small kit for writing an MCP server whose actions are safe to repeat. It handles the parts every such server needs: reading the tool call, writing the action down before it runs, and giving the agent a clear answer when it asks again about an action that already ran (the first result), is still running, or was sent with different details.

RetrySafe's own Stripe and Resend servers are built on it.

## Install

Needs Node 22 or newer.

```sh
npm install @retrysafe/sdk
```

## More

Documentation and source: [github.com/retrysafe/retrysafe](https://github.com/retrysafe/retrysafe). Contact: hello@retrysafe.com.

Apache-2.0.
