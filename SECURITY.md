# Security Policy

## Reporting a vulnerability

Please report security problems privately. Email hello@retrysafe.com with:

- what you found and which part of RetrySafe it affects,
- steps to reproduce it,
- the version or commit you tested.

Do not open a public issue or pull request for a vulnerability. Public reports put other people at risk before a fix exists.

We will acknowledge your report, keep you updated while we investigate, and credit you in the fix notes if you want that.

## Scope

RetrySafe is not yet released. Until it is, only the code on the default branch is supported.

## Our data boundary

Secrets, raw arguments and raw tool responses stay on your machine. If you find a way any of them could leave it, treat that as a vulnerability and report it here.
