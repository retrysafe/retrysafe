# Sandbox runs

Real calls to Stripe test mode and Resend, made by `pnpm test:sandbox`. The tests live in `tests/sandbox/` and run only when `RETRYSAFE_SANDBOX=1`. No key is recorded here or in any result file.

## Where the evidence goes

Each run writes one results file per provider to `.retrysafe/sandbox/` in the repository. Git ignores that folder. Files are named `resend-<UTC time>.json` and `stripe-<UTC time>.json`. A file is only ever created, never replaced, so earlier runs stay. The daily request budget file stays in the OS temporary folder, as before.

The run ID of a full run is the first 10 hex characters of the SHA-256 of the Resend results file followed by the Stripe results file, byte for byte. To recompute it:

```
cat .retrysafe/sandbox/resend-<time>.json .retrysafe/sandbox/stripe-<time>.json | shasum -a 256 | cut -c1-10
```

`sandboxRunId` in `tests/sandbox/support.ts` does the same.

## Run sandbox-2026-11-16-a64cfbaabc

Date: 2026-11-16 (UTC). Four runs were made that day. The first two failed, and the last passed 9 of 9. The passing run's ID is `a64cfbaabc`.

What the failures were. The first two runs stopped on the sandbox's own daily request budget, which allowed 8 Resend calls a day. The budget refused before anything was sent to Resend. The test then reported the outcome as "uncertain", which hid the real cause: nothing had gone out, and the limit was ours.

What changed:

- The daily budget is now 16 Resend calls and 30 Stripe calls a day.
- A budget refusal now fails early with a clear message that names the budget, instead of showing up as "uncertain".

The run after the change passed all 9 tests: EG-050 and EG-052 against Stripe test mode, EG-051, EG-051b and EG-053 against Resend, the site's checkout check, and the site's email check. No results file shows a leaked key. Only Stripe test mode and Resend test addresses were used.

## Run sandbox-2026-11-08-e921ae475f

Date: 2026-11-08 (UTC), 00:43. The fourth November 7 dispatch: the first run on a fresh UTC day after Lane BR's change, the form-post fix (`3aa8661`, deployed at `ffa3525`; CI passed on both). The run is on commit `c08690a`, whose code is `ffa3525`'s. All 9 tests in 4 files passed:

- EG-050 and EG-052 against Stripe test mode. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91k5S8G1r`, on the existing tagged test charge.
- EG-051, EG-051b and EG-053 against Resend. Exactly one email carried the run's subject.
- the site's checkout check: two posts, the same checkout session on the repeat.
- the site's email check: the lost answer was retried with the same key and got the same id back.

It used 5 Stripe test-mode posts, 3 in the provider check and 2 in the checkout check, and Resend test addresses only. No results file shows a leaked key.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-11-08T00-43-20-644Z.json`
- `stripe-2026-11-08T00-43-26-108Z.json`
- `site-checkout-2026-11-08T00-43-27-555Z.json`
- `site-email-2026-11-08T00-43-29-512Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-11-08T00-43-20-644Z.json .retrysafe/sandbox/stripe-2026-11-08T00-43-26-108Z.json | shasum -a 256 | cut -c1-10
```

It gives `e921ae475f`.

## Run sandbox-2026-11-07-c8b9e900e5

Date: 2026-11-07 (UTC), 21:20. The second November 7 dispatch: the first run on a fresh UTC day after Lane FX merged into main (merge `478d87a`, then `f0fcf9f`, a one-line test type fix; CI passed on `f0fcf9f`). The run is on commit `f0fcf9f`. All 9 tests in 4 files passed:

- EG-050 and EG-052 against Stripe test mode. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x918OXv5WK`, on the existing tagged test charge.
- EG-051, EG-051b and EG-053 against Resend. Exactly one email carried the run's subject.
- the site's checkout check: two posts, the same checkout session on the repeat.
- the site's email check: the lost answer was retried with the same key and got the same id back.

It used 5 Stripe test-mode posts, 3 in the provider check and 2 in the checkout check, and Resend test addresses only. No results file shows a leaked key.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-11-07T21-20-18-398Z.json`
- `stripe-2026-11-07T21-20-23-962Z.json`
- `site-checkout-2026-11-07T21-20-25-556Z.json`
- `site-email-2026-11-07T21-20-27-438Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-11-07T21-20-18-398Z.json .retrysafe/sandbox/stripe-2026-11-07T21-20-23-962Z.json | shasum -a 256 | cut -c1-10
```

It gives `c8b9e900e5`.

## Run sandbox-2026-11-05-d0959724aa

Date: 2026-11-05 (UTC), 00:41. Lane OT of the November 4 dispatch: the first run on the first fresh UTC day after the owner tools merged into main (merge `3703e24`, November 5 at 00:40 UTC). The run is on commit `3703e24`. All 9 tests in 4 files passed:

- EG-050 and EG-052 against Stripe test mode. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91OTVHEd0`. Refunds on the existing test charge went from 14 to 15.
- EG-051, EG-051b and EG-053 against Resend. Exactly one email carried the run's subject.
- the site's checkout check: two posts, the same checkout session on the repeat.
- the site's email check: the lost answer was retried with the same key and got the same id back.

It used 5 Stripe test-mode posts, 3 in the provider check and 2 in the checkout check, and Resend test addresses only. No results file shows a leaked key.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-11-05T00-41-53-264Z.json`
- `stripe-2026-11-05T00-41-58-970Z.json`
- `site-checkout-2026-11-05T00-42-00-482Z.json`
- `site-email-2026-11-05T00-42-02-343Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-11-05T00-41-53-264Z.json .retrysafe/sandbox/stripe-2026-11-05T00-41-58-970Z.json | shasum -a 256 | cut -c1-10
```

It gives `d0959724aa`.

## Run sandbox-2026-11-02-1c28de06a8

Date: 2026-11-02 (UTC), 00:01. Lane S5 of the November 1 dispatch: the first run on the first fresh UTC day after both reviewed branches merged into main (`531b3dd` and `b84f254`, November 1). The run is on commit `d727e71`, the last code push. All 9 tests in 4 files passed:

- EG-050 and EG-052 against Stripe test mode. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91M0Kqiy9`. Refunds on the existing test charge went from 13 to 14.
- EG-051, EG-051b and EG-053 against Resend. Exactly one email carried the run's subject.
- the site's checkout check: two posts, the same checkout session on the repeat.
- the site's email check: the lost answer was retried with the same key and got the same id back.

It used 5 Stripe test-mode posts, 3 in the provider check and 2 in the checkout check, and Resend test addresses only. The `stripeMutationsToday` field reads 3 because the provider check writes its file before the checkout check runs. No results file shows a leaked key.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-11-02T00-00-56-919Z.json`
- `stripe-2026-11-02T00-01-03-696Z.json`
- `site-checkout-2026-11-02T00-01-05-385Z.json`
- `site-email-2026-11-02T00-01-07-401Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-11-02T00-00-56-919Z.json .retrysafe/sandbox/stripe-2026-11-02T00-01-03-696Z.json | shasum -a 256 | cut -c1-10
```

It gives `1c28de06a8`.

## Run sandbox-2026-10-29-83c80b0806

Date: 2026-10-29 (UTC), 00:01. Lane S4 of the October 29 dispatch: the first run on the first fresh UTC day after pre-launch mode landed on main (merge `0e7f334`, October 28 at 23:39 UTC). The run is on commit `0e7f334`. All 9 tests in 4 files passed:

- EG-050 and EG-052 against Stripe test mode. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91qfAE7DM`. Refunds on the existing test charge went from 12 to 13.
- EG-051, EG-051b and EG-053 against Resend. Exactly one email carried the run's subject.
- the site's checkout check: two posts, the same checkout session on the repeat.
- the site's email check: the lost answer was retried with the same key and got the same id back.

It used 3 Stripe test-mode mutations and Resend test addresses only. No results file shows a leaked key.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-10-29T00-00-55-590Z.json`
- `stripe-2026-10-29T00-01-01-267Z.json`
- `site-checkout-2026-10-29T00-01-02-777Z.json`
- `site-email-2026-10-29T00-01-04-618Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-10-29T00-00-55-590Z.json .retrysafe/sandbox/stripe-2026-10-29T00-01-01-267Z.json | shasum -a 256 | cut -c1-10
```

It gives `83c80b0806`.

## Run sandbox-2026-10-28-bd823bfb53

Date: 2026-10-28 (UTC), 00:01. The first run on this UTC day, after the last code change: the Lane C2 and C2b merges of October 27 changed the scan's counting rule, and this run is on commit `594bb08`, whose commits after the C2b merge `799249a` change only text. All 9 tests in 4 files passed:

- EG-050 and EG-052 against Stripe test mode. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91l9F0biw`. Refunds on the existing test charge went from 11 to 12.
- EG-051, EG-051b and EG-053 against Resend. Exactly one email carried the run's subject.
- the site's checkout check: two posts, the same checkout session on the repeat.
- the site's email check: the lost answer was retried with the same key and got the same id back.

It used 3 Stripe test-mode mutations and Resend test addresses only. No results file shows a leaked key.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-10-28T00-01-42-292Z.json`
- `stripe-2026-10-28T00-01-51-290Z.json`
- `site-email-2026-10-28T00-01-53-594Z.json`
- `site-checkout-2026-10-28T00-01-55-163Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-10-28T00-01-42-292Z.json .retrysafe/sandbox/stripe-2026-10-28T00-01-51-290Z.json | shasum -a 256 | cut -c1-10
```

It gives `bd823bfb53`.

## Run sandbox-2026-10-27-62452e8fdb

Date: 2026-10-27 (UTC), 00:01. Lane S2 of the October 26 dispatch. The first run on this UTC day, so the Stripe cap was untouched. It ran on commit `9fd7b5c`, with no code change on main after it. Billing, email and outbox files had changed since the last full run on `7d67aa8`, so this was the full run. All 9 tests in 4 files passed:

- EG-050 and EG-052 against Stripe test mode. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91AHyP6Za`, and the server reported it as a replay. Refunds on the existing test charge went from 10 to 11. The changed amount was refused locally, and Stripe answered 400 on a fresh ledger.
- EG-051, EG-051b and EG-053 against Resend. The replay returned the original email, exactly one email carried the run's subject, the operation tag was visible, and the changed body got 409.
- the site's checkout check: two posts, the same checkout session on the repeat.
- the site's email check: the lost answer was retried with the same key and got the same id back.

It used 3 Stripe test-mode mutations and Resend test addresses only. No results file shows a leaked key.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-10-27T00-01-32-002Z.json`
- `stripe-2026-10-27T00-01-37-698Z.json`
- `site-email-2026-10-27T00-01-20-739Z.json`
- `site-checkout-2026-10-27T00-01-39-266Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-10-27T00-01-32-002Z.json .retrysafe/sandbox/stripe-2026-10-27T00-01-37-698Z.json | shasum -a 256 | cut -c1-10
```

It gives `62452e8fdb`.

## Run sandbox-2026-10-25-9d883d64b2

Date: 2026-10-25 (UTC), 00:01. The first run on this UTC day, so the Stripe cap was untouched. It ran after the last code change on main, on commit `7d67aa8`; the commits after it change only text. Lane CL of the October 24 dispatch had been merged before it. All 9 tests in 4 files passed:

- EG-050 and EG-052 against Stripe test mode;
- EG-051 and EG-053 against Resend;
- the site's checkout check;
- the site's email check.

No results file shows a leaked key.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-10-25T00-01-17-204Z.json`
- `stripe-2026-10-25T00-01-22-485Z.json`
- `site-email-2026-10-25T00-01-24-317Z.json`
- `site-checkout-2026-10-25T00-01-25-778Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-10-25T00-01-17-204Z.json .retrysafe/sandbox/stripe-2026-10-25T00-01-22-485Z.json | shasum -a 256 | cut -c1-10
```

It gives `9d883d64b2`.

## Run sandbox-2026-10-24-9c45876f45

Date: 2026-10-24 (UTC), 00:00. The first run on this UTC day, after the last code change, on commit `a597406`. All 9 tests in 4 files passed:
- EG-050 and EG-052 against Stripe test mode;
- EG-051 and EG-053 against Resend;
- the site's checkout check;
- the site's email check.

The run before it, at 23:37 UTC on 2026-10-23, failed one check in the site's email test. The check read "the newest" activity entry, but two entries carried the same fake-clock time. The send itself was correct: the retry with the same key got the same id back. The test now looks the entry up by its id (commit `a8cacee`), and this run followed on a new UTC day.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-10-24T00-00-48-689Z.json`
- `stripe-2026-10-24T00-00-53-905Z.json`
- `site-email-2026-10-24T00-00-38-174Z.json`
- `site-checkout-2026-10-24T00-00-55-361Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-10-24T00-00-48-689Z.json .retrysafe/sandbox/stripe-2026-10-24T00-00-53-905Z.json | shasum -a 256 | cut -c1-10
```

It gives `9c45876f45`.

## Run sandbox-2026-10-19-bb9c124c77 (partial)

Date: 2026-10-19 (UTC), 15:22. One run, made after the last code change of the wave, on commit `1f6c978`. It was the second run on the same UTC day, and the sandbox's own daily cap of 8 Resend requests had 2 left, so it stopped itself before EG-053: nothing was sent past the cap. It used 3 Stripe test-mode mutations, all on the existing test charge `ch_3UPtKJJPyEZLp4x910Cx5FKn`, and 2 Resend test requests to `delivered@resend.dev`.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-10-19T15-22-24-433Z.json`
- `stripe-2026-10-19T15-22-30-175Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-10-19T15-22-24-433Z.json .retrysafe/sandbox/stripe-2026-10-19T15-22-30-175Z.json | shasum -a 256 | cut -c1-10
```

It prints `bb9c124c77`.

### Results

- EG-050, Stripe: pass. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91OU9VX59`. Refunds on the charge went from 6 to 7.
- EG-052, Stripe: pass.
- EG-051 and EG-051b, Resend: pass.
- EG-053, Resend: not run. The daily cap refused it before anything was sent. It passed in run sandbox-2026-10-19-d7a188f7c7 the same day, on the unchanged hardened Resend server.

## Run sandbox-2026-10-19-d7a188f7c7

Date: 2026-10-19 (UTC). One run, made after the last code change of the round, on commit `65db20b`. Only this page was updated after it. It used 3 Stripe test-mode mutations, all on the existing test charge `ch_3UPtKJJPyEZLp4x910Cx5FKn`, and 3 Resend test requests to `delivered@resend.dev`.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-10-19T01-11-34-420Z.json`
- `stripe-2026-10-19T01-11-39-507Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-10-19T01-11-34-420Z.json .retrysafe/sandbox/stripe-2026-10-19T01-11-39-507Z.json | shasum -a 256 | cut -c1-10
```

It prints `d7a188f7c7`.

### Results

- EG-050, Stripe: pass. The reply was dropped after Stripe made the refund. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91AudG6K8`, with `Idempotent-Replayed: true`, and the server reported it as a replay. Refunds on the charge went from 5 to 6.
- EG-052, Stripe: pass. The same key with a changed amount was refused locally as `idempotency_key_conflict`; Stripe answered 400 `idempotency_error`, surfaced the same way.
- EG-051, Resend: pass. The reply was dropped after Resend accepted the email. The replay with the same key returned 200 with the original id, and the email was delivered.
- EG-051b, Resend: pass. The `retrysafe_operation` tag was visible on the email when read back.
- EG-053, Resend: pass. The same key with a changed body got 409 `invalid_idempotent_request`, surfaced as `idempotency_key_conflict`.

## Run sandbox-2026-10-17-f5a54f2697

Date: 2026-10-17 (UTC). One run, made after the last code change of the pre-launch round, on commit `4eb3c7a`. Only this page was updated after it. It used 3 Stripe test-mode mutations, all on the existing test charge `ch_3UPtKJJPyEZLp4x910Cx5FKn`, and 3 Resend requests to Resend's test address.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-10-17T02-34-21-028Z.json`
- `stripe-2026-10-17T02-34-25-494Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-10-17T02-34-21-028Z.json .retrysafe/sandbox/stripe-2026-10-17T02-34-25-494Z.json | shasum -a 256 | cut -c1-10
```

It prints `f5a54f2697`.

### Results

- EG-050, Stripe: pass. The reply was dropped after Stripe made the refund. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91jtuuCvJ`, with `Idempotent-Replayed: true`, and the server reported it as a replay. Refunds on the charge went from 4 to 5, so exactly one new refund was made.
- EG-052, Stripe: pass. The same key with a changed amount was refused locally as `idempotency_key_conflict`. On a fresh ledger, Stripe answered 400 `idempotency_error`, which was surfaced as `idempotency_key_conflict`. The refund count was unchanged.
- EG-051, Resend: pass. The reply was dropped after Resend accepted the email. The replay with the same key returned 200 with the original id. Reading the email back gave 200, with last event `delivered`. The list held exactly one email with the run's subject.
- EG-051b, Resend: pass. The `retrysafe_operation` tag was visible on the email when read back.
- EG-053, Resend: pass. The same key with a changed body got 409 from Resend, which was surfaced as `idempotency_key_conflict`. There was still exactly one email.

## Run sandbox-2026-10-15-1fd3fdfdb8

Date: 2026-10-15 (UTC). This was one run, made after the code had passed review. It tested the code as it stood then. After the run, only the two profiles and this page were updated, to record it.

Evidence files, kept in `.retrysafe/sandbox/`:

- `resend-2026-10-15T00-10-20-540Z.json`
- `stripe-2026-10-15T00-10-25-663Z.json`

Recompute the run ID:

```
cat .retrysafe/sandbox/resend-2026-10-15T00-10-20-540Z.json .retrysafe/sandbox/stripe-2026-10-15T00-10-25-663Z.json | shasum -a 256 | cut -c1-10
```

It prints `1fd3fdfdb8`.

### Results

- EG-050, Stripe: pass. The reply was dropped after Stripe committed the refund. The replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x91wWVFdDN`, with `Idempotent-Replayed: true`, and the server reported it as a replay. Refunds on the charge went from 3 to 4, so exactly one new refund was made.
- EG-052, Stripe: pass. The same key with a changed amount was refused locally as `idempotency_key_conflict`. On a fresh ledger, Stripe answered 400 `idempotency_error`, which was surfaced as `idempotency_key_conflict`. The refund count was unchanged.
- EG-051, Resend: pass. The reply was dropped after Resend accepted the email. The replay with the same key returned 200 with the original id `01a13ce5-3431-7a37-8f3a-fb9b69d52549`. Reading the email back gave 200, with last event `delivered`. The list held exactly one email with the run's subject.
- EG-051b, Resend: pass. The `retrysafe_operation` tag was visible on the email when read back.
- EG-053, Resend: pass. The same key with a changed body got 409 `invalid_idempotent_request` from Resend, which was surfaced as `idempotency_key_conflict`. There was still exactly one email.
- Stripe events facts (read-only): unchanged from the October 13 run. The event was found on the first poll, after 0.5 seconds.

### Calls

- Stripe: 3 mutating requests, within the wave's cap of 5. Charge `ch_3UPtKJJPyEZLp4x910Cx5FKn` was reused (tagged `retrysafe_sandbox`), so no new PaymentIntent was created.
- Resend: 3 mutating requests to `delivered@resend.dev`, within the wave's cap of 3.
- No live key was present or used.

## Run sandbox-2026-10-13-a640138ae1

Date: 2026-10-13 (UTC). The run id is the first 10 hex characters of the SHA-256 of the two result files from the last full run, Resend first, then Stripe. An earlier version of this page said Stripe first; that was wrong, and the independent reviewer confirmed the Resend-first order against the files.

This run predates the evidence folder. Its two result files were written to the OS temporary folder, which later runs overwrite, and they are no longer on disk. The run ID can no longer be recomputed from files. What it rests on is recorded on this page and in the reviewer's milestone-two report.

How each test works: the hardened server runs as a real stdio child process. A local forwarding proxy sits between it and the real API. For the faulted call the proxy forwards the request, waits for the real answer (so the provider has committed), then destroys the socket toward the server. The server sees a lost reply. Its guard replays the same key. A read-only check then confirms exactly one effect.

### Results

| Test | Provider | Result | What was observed |
|---|---|---|---|
| EG-050 | Stripe | pass | Reply dropped after commit. Replay with the same key returned the original refund `re_3UPtKJJPyEZLp4x919lqN0dH` with `Idempotent-Replayed: true`. The original response had no such header. `GET /v1/refunds?charge=...` showed exactly one new refund (1 before, 2 after), amount 100. |
| EG-052 | Stripe | pass | Same key, amount 200 instead of 100. Same ledger: refused locally as `idempotency_key_conflict`, nothing sent. Fresh ledger: Stripe answered 400, error type `idempotency_error`, surfaced as `idempotency_key_conflict`. Refund count unchanged. |
| EG-051 | Resend | pass | Reply dropped after Resend accepted. Replay with the same key returned 200 with the original id `01a1329a-c3b0-727b-9085-4c347710f73d`. `GET /emails/{id}` returned 200 (last_event `delivered`). The recent list held exactly one email with the run's subject, still one after a 3 second wait. |
| EG-053 | Resend | pass | Same key, different body. Resend answered 409, name `invalid_idempotent_request`, surfaced as `idempotency_key_conflict`. Still exactly one email in the list. |

### Objects

- Stripe charge reused for all refunds: `ch_3UPtKJJPyEZLp4x910Cx5FKn` (test mode, created by this lane's first successful setup call: PaymentIntent 5000 usd, `pm_card_visa`, metadata `retrysafe_sandbox=1`).
- Stripe refunds, each 100 cents: `re_3UPtKJJPyEZLp4x91Qv9Ceg8` (earlier Stripe-only run), `re_3UPtKJJPyEZLp4x919lqN0dH` (final full run, the one in the table).
- Resend emails to `delivered@resend.dev` from `onboarding@resend.dev`: `01a13299-cab2-7ace-82d1-5de2b533d6f7` (first run), `01a1329a-c3b0-727b-9085-4c347710f73d` (final full run).
- Operation ids (also the idempotency keys) of the final run: `sandbox-eg050-57ac3a56` (Stripe), `sandbox-eg051-7e0b4ca0` (Resend).

### Request counts

| Provider | Mutating requests | Cap for this lane | Daily cap |
|---|---|---|---|
| Stripe | 9 | 15 | 100 |
| Resend | 6 | 8 | 50 |

Stripe: 2 PaymentIntent attempts refused with 400 (see below), 1 PaymentIntent created, then 3 per EG-050/EG-052 pass across 2 passes (original refund, replay, changed-amount call). Resend: 3 per EG-051/EG-053 pass across 2 passes (original send, replay, changed-body call). The first Resend pass ran together with a failed Stripe setup; the Stripe suite was then re-run alone until it passed, and one final full `pnpm test:sandbox` passed. Read-only GETs (charges, refunds, events, emails) are not counted.

### Events facts (read-only GETs)

These were the unverified items for the Stripe Events scan. They are facts about Stripe, and they still stand. The hardened Stripe server no longer uses the Events scan (see "Server fixes" below), so the profiles keep it as a documented capability only.

- Path: `GET /v1/events` works. `type=refund.created` and `created[gte]=<unix seconds>` filters both work, with `limit=100`.
- `refund.created` is a real event name. A refund also produced `charge.refunded`. Both carried our key. `charge.refund.updated` and `refund.updated` did not appear with the key in this window.
- `request.idempotency_key` is present on those events and equals the key we sent. `Event.request` held exactly two fields: `id` and `idempotency_key`.
- For `refund.created`, `data.object.id` is the refund id.
- Lag: the event was listed on the first poll, 0.7 to 0.8 seconds after the refund, in every run. That is an observation, not a documented bound, so the profile keeps `lag_budget` null.

### Differences from the fakes and from the docs

- Stripe's current API version rejects `payment_method_types` on PaymentIntent create with 400: "no longer supported". The setup call now uses `automatic_payment_methods[enabled]=true` and `automatic_payment_methods[allow_redirects]=never`. This only affects the test's setup call, not the hardened server.
- Resend replays carry `Idempotent-Replayed: true` on the 200, like Stripe. The spec's provider facts do not mention it. The Resend profile now records it.
- Resend responses carried no request-id header that the proxy could see. Stripe's did (`req_...`).
- Resend's list showed a new email within about a second. That is one observation of list timing, not a test of the list scan. The scan never ran as a recovery in this run. When the reviewer's later run did reach it, it matched another email with the same recipient and subject and reported a send that never happened. The list scan has since been removed from the hardened Resend server. No lag bound is documented, and the profile keeps `lag_budget` null.
- Stripe returns the refund `id` field, confirmed. The Stripe profile's `receipt_field` was null (not documented); it is now `id`.
- Not exercised: the concurrent-request 409 cases for both providers, a cached 500, key expiry after 24 hours, the Stripe Events scan as the recovery path (it never ran as one, and has since been removed from the server) and the Resend list scan as the recovery path (replay worked first every time), and payment intent creation under fault. `stripe/payment_intents.create` stays DOCUMENTED. `resend/emails.send` stays VERIFIED on the replay path alone.

### Server fixes

None during the run. The hardened Stripe and Resend servers worked against the real APIs unchanged.

After the milestone-two review, the Resend server's list scan was removed, and each send now carries its operation ID as the tag `retrysafe_operation`. The tag has not been sent to the real Resend yet. The next sandbox run should confirm Resend accepts it and shows it on `GET /emails/{id}`.

After the third milestone-two review, the Stripe server's Events check was removed as well. Two ways of matching an event to a call both failed review, and the check was never exercised against real Stripe as a recovery path. Recovery is now replay with the same key, inside the 24-hour key lifetime. A lost action that cannot be replayed stays uncertain until a person resolves it. Neither hardened server passes a provider's error message text to the agent or the ledger any more; they use their own wording plus the provider's error type and code. None of this was run against the real APIs. The Resend and Stripe requests the sandbox suite sends are unchanged by this fix.
