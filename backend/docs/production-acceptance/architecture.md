# Production acceptance architecture

The release target is one backend owner per persistent authentication and application data root. Each deployment selects one global WhatsApp engine. The two supported engine selections require separate live results. The local build, database, dashboard, and Compose checks can run without WhatsApp accounts. Live engine, recovery, and capacity checks require disposable staging.

| Gate | Required evidence |
| --- | --- |
| G4-BUILD | Locked installation with the pinned Node version on Linux, lifecycle patch checks, backend and frontend builds, unit and documentation results, and real SQLite and PostgreSQL boots |
| G4-UX | Role and tenant access against the staging API, desktop and mobile keyboard checks, redacted proxy inventory, correct assignment and capacity state, operation cancellation and retry behavior |
| G4-LIVE | Both global engine selections tested with direct and managed traffic, independent signed network observations for every admitted protocol and route, and verified runtime teardown |
| G4-RECOVERY | Applicable G3 proof, controlled crashes and restoration on copies, and proof that ownership fences persist until retirement |
| G4-LOAD | Independent engine measurements at 34, 68, 102 and 136 connected sessions, 300 application users with an approved workload, plus soak, reconnect and proxy failure observations |
| G4-DEPLOY | Image build and health, one owner, persistent data, restricted capabilities, trusted containment, redacted logs, alerts, and a successful rollback rehearsal |
| G4-RELEASE | Gate results reviewed, deployment approved, limited canary observed, and operator signoff recorded |

Proxy registry, runtime attempts, network evidence, allocation, and proxy mutations default to disabled in both Compose configurations. When supplied, the staging overlay mounts evidence read-only. Backend admission checks still apply. The existing 8 GiB backend memory setting is a deployment default. Capacity and resource tuning require measurements on the intended host.

See the [master plan ledger](../../../implemtaion%20plan/00_MASTER_PLAN.md) for observed results and the [operator workflow](workflow.md) for staging.
