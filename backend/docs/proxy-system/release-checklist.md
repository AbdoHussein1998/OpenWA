# Managed proxy release review · 22 December 2026

**Decision — hold live rollout.** The stopped-session rehearsal is repeatable. A live canary still needs an authorized disposable account, a controlled external proxy, an independent external observer, and routing evidence for that exact deployment. The API currently refuses public session changes.

## Controls reviewed

| Layer | Behavior in the working tree |
|---|---|
| [Startup](../../src/config/env.validation.ts) | Rejects network evidence, allocation and mutation enablement. The additional staging validator still requires Linux Baileys. Browser identity support in the verifier does not enable browser launches. |
| [API gate](../../src/modules/proxy/proxy-feature-gate.ts) | Reports mutations disabled and rejects session-changing requests even if startup validation is bypassed. Registry features have a separate switch. |
| [Controller](../../src/modules/proxy/proxy.controller.ts) | Requires an unscoped key and the endpoint capability. Assign and Retry require ASSIGN. Selected deployment also passes the mutation gate. Deleting a bound record requires that gate inside the transaction. |
| [Dashboard](../../../frontend/src/pages/Proxies.tsx) | Uses the capabilities response and inventory. Retry can requeue eligible existing work while creation of new assignments is disabled. A completed operation alone cannot confirm actual traffic. |
| [Worker](../../src/modules/proxy/proxy-job-store.service.ts) | Rejects stale retry attempts and mismatched generations. A missing owner or an unresolved replacement blocks restart replay. Turning off a flag does not revert committed configuration. |

## Reproduce the stopped-session rehearsal

Use the isolated local test image built from the matching source revision. Run from the repository root in PowerShell.

```powershell
$spec = (Resolve-Path backend/src/modules/proxy/session-runtime-attempt.integration.spec.ts).Path
docker run --rm --init --network none --mount "type=bind,source=$spec,target=/app/src/modules/proxy/session-runtime-attempt.integration.spec.ts,readonly" openwa-eligibility:local node_modules/.bin/jest --runInBand --silent src/modules/proxy/session-runtime-attempt.integration.spec.ts -t 'stopped canary'
```

The test exercises the assignment service, signed evidence reader, database transactions and STOP completion. Its synthetic engine descriptor, test key and locally generated observations never authorize production. It makes no external connections.

1. Assign the prior proxy to one stopped session with preserve. Check that the operation completes without a runtime.
2. Remove the evidence file just before candidate assignment commits. Verify that the database retains the old binding and creates no extra job or operation.
3. Restore fixture evidence, switch to the candidate, then withdraw candidate eligibility. Reassign the previous eligible proxy with preserve and verify the old capacity counts. A new candidate assignment must be rejected.

## Live acceptance and rollback

- Before a reviewed canary build, resolve the [staging checks](restart-and-routing-plan.md) and document which runtime, route, observer and immutable image passed. Keep automatic allocation off. Use an isolated network policy that denies direct egress.
- Record the previous proxy, capacity, lifecycle intent, operation ID and generation for one authorized stopped session. Verify both routes independently. Preserve the existing profile and authentication. Do not log credentials or session data.
- Assign with preserve, verify STOP, then start explicitly. Correlate operation, lease, attempt, actual runtime count and independent observations. Exercise reconnect, media, failure, restart and reassignment. A direct connection, unexpected traffic, unresolved ownership, missing evidence or second runtime stops the trial.
- On failure, freeze new assignments and isolate the affected runtime. Verify closure before any replacement. Keep ambiguous attempts quarantined. Preserve the job history and authentication data. Do not clear locks manually or switch to direct egress.
- Once safe, restore the prior verified route with preserve through the approved management interface. Confirm capacity, intent, one matching runtime after explicit start and the previous observed exit. If the old route lacks evidence or the interface remains gated, leave the session stopped. Do not expand the trial until the recovery is independently confirmed.
