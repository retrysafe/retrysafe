# Contributing to RetrySafe

Thanks for helping. RetrySafe is licensed under Apache-2.0. By contributing, you agree your work is licensed the same way.

## Sign off every commit (DCO)

We use the Developer Certificate of Origin instead of a contributor license agreement. The full text is at https://developercertificate.org.

Signing off is a statement that you wrote the change, or have the right to submit it under the project's open source license. It adds one line to your commit message:

    Signed-off-by: Your Name <you@example.com>

Add it automatically with the `-s` flag:

    git commit -s -m "Describe the change"

The name and email must match your git identity. A bot checks every pull request, and a pull request with an unsigned commit cannot be merged.

If you forgot, fix the last commit with `git commit --amend -s --no-edit`. For several commits, rebase with `git rebase --signoff main` and force-push your branch.

## Setting up

You need Node 22 or newer and pnpm.

    pnpm install
    pnpm lint
    pnpm typecheck
    pnpm test
    pnpm test:acceptance
    pnpm licenses:check

All of these must pass before a pull request is merged.

## Rules of the road

- TypeScript is strict. Do not use `any` in `packages/core`.
- Do not add a dependency with a copyleft license (GPL, AGPL, LGPL, SSPL, EUPL, MPL, CDDL, EPL, OSL, CC-BY-SA). `pnpm licenses:check` enforces this. The rule is about what our published packages depend on. A separate program that runs on its own, that our code never links, and that we never hand to anyone is not one of those dependencies.
- Secrets, raw arguments and raw tool responses must never be sent to the hosted store.
- Write user-facing text in plain language. Be direct and specific.

## Reporting security problems

Do not use public issues. See SECURITY.md.
