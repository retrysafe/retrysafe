# @retrysafe/profiles

An Effect Profile is a short YAML file that says how one provider operation behaves when it is repeated: where it takes its idempotency key, how long the provider remembers that key, and how to ask the provider whether the action already happened.

This package reads, checks and uses those files. It also carries the profiles RetrySafe ships (Stripe, Resend and others) in its `profiles` folder, and the JSON Schema they are checked against in `schema`.

## Install

Needs Node 22 or newer.

```sh
npm install @retrysafe/profiles
```

## Use it

```js
import { loadProfile, bundledProfilesDir } from "@retrysafe/profiles";
import { join } from "node:path";

const profile = loadProfile(join(bundledProfilesDir(), "stripe", "refunds.create.yaml"));
```

Files sit at `<provider>/<operation>.yaml`. To check your own, use the command line from the [`@retrysafe/cli`](https://www.npmjs.com/package/@retrysafe/cli) package:

```sh
npx @retrysafe/cli profile validate profiles
```

Every fact in a shipped profile comes from the provider's own documentation or was proven against its test mode. Where the provider does not say, the value is `null` and a comment says so.

## More

Documentation and source: [github.com/retrysafe/retrysafe](https://github.com/retrysafe/retrysafe). Contact: hello@retrysafe.com.

Apache-2.0.
