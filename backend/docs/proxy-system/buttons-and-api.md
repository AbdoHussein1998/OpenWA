# Dashboard controls and HTTP contracts

[Audit overview](README.md) · [Runtime](runtime.md) · [Development](development.md)

## From navigation to the controller

1. [Layout](../../../frontend/src/components/Layout.tsx) links to `/admin/proxies`. [App](../../../frontend/src/App.tsx) mounts `Proxies` through `RoleRoute`. [roleAccess](../../../frontend/src/utils/roleAccess.ts) grants `canManageProxies` to admin.
2. [Proxies.tsx](../../../frontend/src/pages/Proxies.tsx) owns queries, notices, the selected action, a synchronous click lock and busy state. `ProxyDialog` owns form fields. Opening a form does not submit a request. The modal footer's Confirm button targets `proxy-action-form` by ID. Follow `allowed` → `onSubmit` → action switch → `run`.
3. [proxyClient](../../../frontend/src/services/proxyClient.ts) constructs paths and JSON bodies. [api.ts](../../../frontend/src/services/api.ts) exports `proxyApi = createProxyClient(request)`, attaches the current X-API-Key and merges request headers. [Types](../../../frontend/src/types/proxy.ts) and [policy helpers](../../../frontend/src/utils/proxyPolicy.ts) define response shapes and safe error handling.
4. [ProxyController](../../src/modules/proxy/proxy.controller.ts) requires an unscoped key plus the action capability. [Request DTOs](../../src/modules/proxy/dto/proxy-request.dto.ts) validate inputs. [Response DTOs](../../src/modules/proxy/dto/proxy-response.dto.ts) restrict public output. An enabled control can still receive an authorization or policy error.

## Button map

Paths below are relative to `/api/admin`. P means `proxies`, O means `proxy-operations`. Permissions omit the `PROXY_` prefix. **Closed** means blocked by the current public mutation gate. Status codes for those rows describe the implemented contract after admission.

| UI event | Client → controller | Method and path | Permission | Service and expected outcome |
|---|---|---|---|---|
| Enter page, Refresh | capabilities → capabilities | GET P/capabilities | READ | Feature gate returns registry and mutations booleans |
| Load cards | list → list | GET P | READ | Registry list, safe records with counts and test history |
| Add proxy → Confirm | create → create | POST P | CREATE | Registry create → 201 saved record |
| Test | test → test | POST P/:id/test | TEST | Test service → 200 success or diagnostic result |
| Edit → Confirm | edit → update | PATCH P/:id | UPDATE | Registry update → 200. Bound route change → **closed**, reconfiguration updateBoundRoute → 202 |
| Deploy, no sessions | deploy → deploy | POST P/:id/deploy | DEPLOY | Deployment deploy → 200, affectedCount 0 |
| Deploy with sessions | deploy → deploy | POST P/:id/deploy | DEPLOY | **Closed**. Reconfiguration assign, scope deploy → 202 |
| Manage capacity | capacity → capacity | PATCH P/:id/deployment | DEPLOY | Deployment setCapacity → 200 |
| Picker binding labels | assignments → assignments | GET P/assignments | READ | Registry listAssignments → sessionId and proxyId pairs |
| Assign / reassign | assign → assign | POST P/:id/assign-sessions | ASSIGN | **Closed**. Reconfiguration assign, scope bulk → 202 |
| Unassign | assignSession → assignSession | PUT sessions/:id/proxy | ASSIGN | **Closed**. Single scope, proxyId null → 202. The client also supports a target ID |
| Delete | remove → remove | DELETE P/:id | DELETE | Unused cleanup available. Bound deletion remains closed. deleteProxy → 202 receipt with operationId, affectedCount and accepted status |
| Track / refresh operation | operation → operation | GET O/:operationId | READ | Operation get → aggregate and job details |
| Retry failed job | retry → retryOperation | POST O/:operationId/sessions/:targetId/retry/:expectedAttempts | ASSIGN | Reconciler requestRetry → 202 with requeued boolean. Server requires registry and job eligibility. UI requires retryEnabled |

### Why a click can appear to do nothing

- **Add disabled** means registry unavailable, page busy, or inventory error. Inspect the capabilities response first. A failed capabilities request differs from an explicit false. Refresh retries capabilities and invalidates data when registry is available.
- **Confirm disabled** means the form did not meet local validation, a required query failed, permissions changed, or a submission is running. Edit requires a nonempty patch. A route edit of an assigned proxy requires mutations. Cancel and close are blocked while busy.
- **Deploy available, picker absent** is expected in registry-only mode. The picker mounts only for deploy, assign or unassign with mutations enabled. Assignment also requires a deployed, non-deleting card. Deleting cards disable ordinary actions.
- **Test shows a failure after HTTP 200** means the API performed a diagnostic. Read `ok` and `code`. For 429 wait for the limiter. For 409 `PROXY_TEST_STALE`, reload the edited route and retest.
- **Session badge changed** reflects persisted route intent. Verify operation and job outcomes separately. [Sessions](../../../frontend/src/pages/Sessions.tsx) renders [ProxyBadge](../../../frontend/src/components/ProxyBadge.tsx). No managed picker is wired there. The optional legacy field uses [proxyUi](../../../frontend/src/utils/proxyUi.ts) and the build-time flag `VITE_LEGACY_SESSION_PROXY_INPUT`.

## Worked request sequence

Illustrative bodies only. Use a disposable test database. The sample hostname is reserved for documentation. No real tunnel is expected.

**1. Add** with POST P

```json
{"name":"QA West","scheme":"http","host":"proxy.example","port":8080,"authMethod":"none"}
```

Enter host separately from scheme and port. Name is 1–100 characters with non-whitespace content. Port is an integer 1–65535. For `username-password` supply both credentials. SOCKS4 disallows authentication. HTTP(S) usernames cannot contain a colon. SOCKS5 enforces 255 bytes per field, so the UI's character-length checks alone are insufficient. The dialog clears credential inputs when submitting, including on rejection. Re-enter them before retrying. Edit uses `secretAction` retain, remove or replace. A rename preserves the existing test. Changing connectivity increments configRevision and clears test history.

**2. Test** with POST P/:id/test, no request body. Example diagnostic

```json
{"ok":false,"code":"AUTH","latencyMs":93,"testedAt":"2026-12-20T10:00:00.000Z"}
```

Success returns `ok:true` plus ip, latencyMs and testedAt. The card reads lastTestStatus, lastExitIp, lastLatencyMs and lastTestAt after refresh. A probe failure does not change SAVED to a separate failed lifecycle state.

**3. Deploy** with POST P/:id/deploy

```json
{"capacity":3,"existingSessionIds":[],"startPolicy":"preserve"}
```

Capacity is 1–2,147,483,647. A repeat with identical capacity is a no-op. A different value on an already deployed record uses PATCH P/:id/deployment with just capacity. New deployments and bindings require a successful current-revision test less than 24 hours old. See [eligibility and workflow](eligibility-and-workflow.md).

**4. Assignment contract, currently closed** with POST P/:id/assign-sessions

```json
{"sessionIds":["11111111-1111-4111-8111-111111111111"],"startPolicy":"preserve"}
```

The picker queries `sessionApi.list` plus bindings, searches name and ID, and shows badges and current managed names. It requires successful queries and selected IDs still in the session list. Bulk accepts 1–500 unique UUIDs. Unassign uses one radio selection and sends `{"proxyId":null,"startPolicy":"preserve"}`. For deploy with selected sessions use existingSessionIds. The estimate excludes sessions already on target. It does not reserve slots.

**5. Track** the returned operation. `accepted()` distinguishes asynchronous responses by pendingCount. Delete uses the separate receipt. `track()` validates the UUID and updates `?operation=` using history replacement. Copy that URL to resume. Operation polling runs every 3 seconds until error or COMPLETED, FAILED or SUPERSEDED. Responses must match the requested ID. Inspect per-session failures before retrying. An accepted request can finish later or fail.

## State and replay details

- Capabilities are fresh for 15 seconds with focus refetch. Inventory polls every 15 seconds while enabled. Completion, errors and operation updates invalidate proxy inventory, assignment and session queries. A stale screen can outlive a server permission change.
- The dialog sorts IDs and retains a random idempotency key for the last matching selection, policy and applicable capacity during its mounted lifetime. The server scopes replay by actor and endpoint, hashes the canonical payload and rejects conflicting reuse. A remounted dialog has no previous key. After an ambiguous response, check existing work before resubmission.
- Create has no replay contract. PATCH rejects Idempotency-Key with `PROXY_EDIT_IDEMPOTENCY_UNSUPPORTED`. Empty deploy and capacity changes have their own state checks. Delete finds the existing delete operation by proxy ID.
- UI error codes are allowlisted. Unexpected values become an HTTP status or UNKNOWN_PROXY_ERROR. Never display raw exception bodies or submitted credentials to make troubleshooting easier.
