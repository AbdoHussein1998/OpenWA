# Database Design

OpenWA uses two TypeORM connections:

- **`data` connection** (`DATABASE_TYPE=postgres | sqlite`): sessions, proxies, messages, webhooks, templates, automation, integrations, status updates, and operational logging (`log_events`, `log_ingestion_checkpoints`, `log_incident_*`, `log_archives`).
- **`main` connection** (always SQLite `MAIN_DATABASE_NAME`, default `./data/main.sqlite`): API keys, audit logs, team leaders, and agents.

## Naming Convention

Entity columns are **camelCase** across both connections. The exception is **`message_batches`**, which uses snake_case columns (`batch_id`, `session_id`, `current_index`, `created_at`, `updated_at`, `started_at`, `completed_at`).

## Operational Logging Storage & Retention

See the [logging table guide for investigating agents](logging/12-logging-tables-and-agent-diagnostics.md) for each table's purpose, join keys, example queries and interpretation.

[Real-time ingestion](logging/10-realtime-streaming-and-shutdown.md) targets the notified file on the shared `data` connection. Event insertion and checkpoint advancement are atomic. Socket acknowledgement follows commit. No new table or migration is required. Recovery, shutdown and polling fallback can still scan the directory.

- All 8 logging entities live under `backend/src/modules/logging/entities/` on the shared `data` connection (same TypeORM style as `Session` and `Message`), created by dual-dialect migration `1798040000000-AddApplicationLoggingTables.ts`.
- Local NDJSON spool files serve solely as a crash-safe write buffer with a **24-hour cleanup policy** (`LOG_DISK_RETENTION_HOURS=24`) and unlinked once committed into `log_events` and `log_archives`.
- All log levels (`fatal` through `trace`) are persisted by default (`LOG_STORAGE_LEVEL=trace`).
- Database rows live for **6 months** (`LOG_RETENTION_DAYS=180`), truncated every 6 months via PostgreSQL `pg_cron` job `al_hakim_log_truncate_6m` (`0 0 1 */6 *`) when available, or rolling batched DELETE fallback otherwise.
- All 8 logging tables are excluded from `/api/infra/data/export` via `EXPORT_TABLE_EXCLUSIONS`.

## `data` Connection Tables

### `automation_rules`

```sql
CREATE TABLE "automation_rules" (
  "id" uuid PRIMARY KEY NOT NULL,
  "sessionId" uuid NOT NULL,
  "name" varchar NOT NULL,
  "enabled" boolean NOT NULL,
  "conditions" text,
  "replyText" text NOT NULL,
  "cooldownSeconds" integer NOT NULL,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

### `baileys_stored_messages`

```sql
CREATE TABLE "baileys_stored_messages" (
  "id" uuid PRIMARY KEY NOT NULL,
  "sessionId" uuid NOT NULL,
  "waMessageId" varchar NOT NULL,
  "serializedMessage" text NOT NULL,
  "createdAt" timestamp NOT NULL
);
```

### `conversation_mappings`

```sql
CREATE TABLE "conversation_mappings" (
  "id" uuid PRIMARY KEY NOT NULL,
  "sessionId" varchar NOT NULL,
  "chatId" varchar NOT NULL,
  "pluginId" varchar NOT NULL,
  "instanceId" varchar NOT NULL,
  "providerConversationId" varchar NOT NULL,
  "handoverState" varchar NOT NULL,
  "metadata" text,
  "updatedAt" timestamp NOT NULL
);
```

### `ingress_events`

```sql
CREATE TABLE "ingress_events" (
  "id" varchar PRIMARY KEY NOT NULL,
  "instanceId" varchar NOT NULL,
  "pluginId" varchar NOT NULL,
  "providerDeliveryId" varchar NOT NULL,
  "route" varchar NOT NULL,
  "payload" text,
  "payloadHash" varchar,
  "sessionId" varchar,
  "dispatchState" varchar,
  "dispatchAttempts" integer NOT NULL,
  "lastDispatchAt" text,
  "createdAt" timestamp NOT NULL
);
```

### `integration_delivery_failures`

```sql
CREATE TABLE "integration_delivery_failures" (
  "id" uuid PRIMARY KEY NOT NULL,
  "direction" varchar NOT NULL,
  "pluginId" varchar NOT NULL,
  "instanceId" varchar NOT NULL,
  "sessionId" varchar,
  "deliveryId" varchar,
  "attempts" integer NOT NULL,
  "lastError" text NOT NULL,
  "payload" text,
  "redriven" varchar NOT NULL,
  "createdAt" timestamp NOT NULL
);
```

### `lid_mappings`

```sql
CREATE TABLE "lid_mappings" (
  "lid" varchar PRIMARY KEY NOT NULL,
  "phone" varchar,
  "sessionId" varchar,
  "updatedAt" timestamp NOT NULL
);
```

### `log_archives`

```sql
CREATE TABLE "log_archives" (
  "id" varchar PRIMARY KEY NOT NULL,
  "segmentKey" varchar NOT NULL,
  "dateUtc" varchar NOT NULL,
  "instanceId" varchar NOT NULL,
  "status" varchar NOT NULL,
  "sha256" varchar NOT NULL,
  "entryCount" integer NOT NULL,
  "uncompressedBytes" bigint NOT NULL,
  "compressedBytes" bigint NOT NULL,
  "firstEventAt" text,
  "lastEventAt" text,
  "createdAt" text NOT NULL,
  "completedAt" text
);
```

### `log_events`

```sql
CREATE TABLE "log_events" (
  "rowId" integer PRIMARY KEY NOT NULL,
  "eventId" varchar NOT NULL,
  "ts" bigint NOT NULL,
  "bootId" varchar NOT NULL,
  "sequenceNo" integer NOT NULL,
  "level" varchar NOT NULL,
  "component" varchar,
  "eventType" varchar,
  "sessionId" varchar,
  "incidentId" varchar,
  "correlationId" varchar,
  "requestId" varchar,
  "operationId" varchar,
  "engineGenerationId" varchar,
  "connectionAttemptId" varchar,
  "browserInstanceId" varchar,
  "providerId" varchar,
  "proxyId" varchar,
  "jobId" varchar,
  "installationId" varchar,
  "errorCode" varchar,
  "status" varchar,
  "record" text NOT NULL
);
```

### `log_incident_evidence`

```sql
CREATE TABLE "log_incident_evidence" (
  "scope" varchar PRIMARY KEY NOT NULL,
  "eventId" varchar PRIMARY KEY NOT NULL,
  "ts" bigint NOT NULL,
  "bootId" varchar NOT NULL,
  "seq" integer NOT NULL,
  "evidence" text NOT NULL
);
```

### `log_incident_links`

```sql
CREATE TABLE "log_incident_links" (
  "incidentId" varchar PRIMARY KEY NOT NULL,
  "eventId" varchar PRIMARY KEY NOT NULL,
  "scope" varchar NOT NULL,
  "ts" bigint NOT NULL
);
```

### `log_incident_projection`

```sql
CREATE TABLE "log_incident_projection" (
  "id" integer PRIMARY KEY NOT NULL,
  "cursor" bigint NOT NULL,
  "lostRows" bigint NOT NULL
);
```

### `log_incident_scopes`

```sql
CREATE TABLE "log_incident_scopes" (
  "scope" varchar PRIMARY KEY NOT NULL,
  "lastTs" bigint NOT NULL,
  "evidenceCount" integer NOT NULL,
  "overflow" boolean NOT NULL
);
```

### `log_incidents`

```sql
CREATE TABLE "log_incidents" (
  "incidentId" varchar PRIMARY KEY NOT NULL,
  "scope" varchar NOT NULL,
  "openedTs" bigint NOT NULL,
  "lastTs" bigint NOT NULL,
  "status" varchar NOT NULL,
  "category" varchar NOT NULL,
  "sessionId" varchar,
  "summary" text NOT NULL
);
```

### `log_ingestion_checkpoints`

```sql
CREATE TABLE "log_ingestion_checkpoints" (
  "sourceKey" varchar PRIMARY KEY NOT NULL,
  "day" varchar NOT NULL,
  "byteOffset" bigint NOT NULL,
  "discarding" boolean NOT NULL,
  "invalidCount" integer NOT NULL,
  "identity" varchar NOT NULL,
  "complete" boolean NOT NULL,
  "updatedAt" text
);
```

### `message_batches`

```sql
CREATE TABLE "message_batches" (
  "id" uuid PRIMARY KEY NOT NULL,
  "batch_id" varchar NOT NULL,
  "session_id" varchar NOT NULL,
  "status" varchar NOT NULL,
  "messages" text NOT NULL,
  "options" text,
  "progress" text,
  "results" text,
  "current_index" varchar NOT NULL,
  "created_at" timestamp NOT NULL,
  "updated_at" timestamp NOT NULL,
  "started_at" text,
  "completed_at" text
);
```

### `messages`

```sql
CREATE TABLE "messages" (
  "id" uuid PRIMARY KEY NOT NULL,
  "sessionId" varchar NOT NULL,
  "waMessageId" varchar,
  "idempotencyKey" varchar,
  "sendRequestHash" varchar,
  "chatId" varchar NOT NULL,
  "chatName" varchar,
  "author" varchar,
  "from" varchar NOT NULL,
  "to" varchar NOT NULL,
  "sentByPhone" varchar,
  "sentToPhone" varchar,
  "body" text,
  "type" varchar NOT NULL,
  "direction" varchar NOT NULL,
  "timestamp" bigint,
  "metadata" text,
  "mediaPath" varchar,
  "mediaMimetype" varchar,
  "status" varchar NOT NULL,
  "createdAt" timestamp NOT NULL
);
```

### `plugin_instances`

```sql
CREATE TABLE "plugin_instances" (
  "id" varchar PRIMARY KEY NOT NULL,
  "pluginId" varchar NOT NULL,
  "instanceId" varchar NOT NULL,
  "sessionScope" varchar,
  "secret" varchar NOT NULL,
  "verifyToken" varchar,
  "config" text,
  "enabled" varchar NOT NULL,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

### `proxies`

```sql
CREATE TABLE "proxies" (
  "id" uuid PRIMARY KEY NOT NULL,
  "name" varchar NOT NULL,
  "scheme" varchar NOT NULL,
  "host" varchar NOT NULL,
  "port" integer NOT NULL,
  "authMethod" varchar NOT NULL,
  "secretEncrypted" text,
  "secretRequired" boolean NOT NULL,
  "status" varchar NOT NULL,
  "capacity" integer,
  "configRevision" integer NOT NULL,
  "deployedAt" text,
  "lastTestStatus" varchar,
  "lastTestAt" text,
  "lastExitIp" varchar,
  "lastLatencyMs" integer,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

### `proxy_backup_history`

```sql
CREATE TABLE "proxy_backup_history" (
  "kind" varchar PRIMARY KEY NOT NULL,
  "id" varchar PRIMARY KEY NOT NULL,
  "payload" text NOT NULL
);
```

### `proxy_operations`

```sql
CREATE TABLE "proxy_operations" (
  "id" uuid PRIMARY KEY NOT NULL,
  "type" varchar NOT NULL,
  "proxyId" varchar,
  "actorId" varchar NOT NULL,
  "endpointScope" varchar NOT NULL,
  "idempotencyKey" varchar,
  "payloadHash" varchar,
  "status" varchar NOT NULL,
  "affectedCount" integer NOT NULL,
  "lastErrorCode" varchar,
  "completedAt" text,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

### `proxy_reconfiguration_jobs`

```sql
CREATE TABLE "proxy_reconfiguration_jobs" (
  "id" uuid PRIMARY KEY NOT NULL,
  "operationId" varchar NOT NULL,
  "sessionId" varchar NOT NULL,
  "desiredProxyConfigVersion" integer NOT NULL,
  "desiredLifecycleGeneration" integer NOT NULL,
  "reason" varchar NOT NULL,
  "action" varchar NOT NULL,
  "status" varchar NOT NULL,
  "attempts" integer NOT NULL,
  "lastErrorCode" varchar,
  "leaseOwner" varchar,
  "leaseToken" varchar,
  "leaseUntil" text,
  "nextAttemptAt" text,
  "retirementAttemptId" varchar,
  "retirementOwnerId" varchar,
  "retirementRequired" boolean NOT NULL,
  "retirementVerifiedAt" text,
  "completedAt" text,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

### `session_runtime_attempts`

```sql
CREATE TABLE "session_runtime_attempts" (
  "id" varchar PRIMARY KEY NOT NULL,
  "sessionId" varchar NOT NULL,
  "ownerId" varchar NOT NULL,
  "incarnation" varchar NOT NULL,
  "proxyConfigVersion" integer NOT NULL,
  "lifecycleGeneration" integer NOT NULL,
  "runtimeKind" varchar NOT NULL,
  "providerFingerprint" varchar NOT NULL,
  "state" varchar NOT NULL,
  "retirementReference" varchar,
  "reservedAt" text NOT NULL,
  "retiredAt" text
);
```

### `session_tombstones`

```sql
CREATE TABLE "session_tombstones" (
  "sessionId" varchar PRIMARY KEY NOT NULL,
  "name" varchar NOT NULL,
  "ownerTeamLeaderId" varchar,
  "deletedAt" text NOT NULL
);
```

### `sessions`

```sql
CREATE TABLE "sessions" (
  "id" uuid PRIMARY KEY NOT NULL,
  "name" varchar NOT NULL,
  "ownerTeamLeaderId" varchar,
  "status" varchar NOT NULL,
  "phone" varchar,
  "targetPhone" varchar,
  "pushName" varchar,
  "config" text NOT NULL,
  "assignedProxyId" varchar,
  "proxyConfigVersion" integer NOT NULL,
  "lifecycleIntent" varchar NOT NULL,
  "lifecycleGeneration" integer NOT NULL,
  "everStarted" boolean,
  "legacyProxySecretRequired" boolean NOT NULL,
  "proxyUrl" varchar,
  "proxyType" varchar,
  "connectedAt" text,
  "lastActiveAt" text,
  "nodeId" varchar,
  "claimedAt" text,
  "nodeUrl" varchar,
  "leaseExpiresAt" text,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

### `status_updates`

```sql
CREATE TABLE "status_updates" (
  "id" uuid PRIMARY KEY NOT NULL,
  "sessionId" uuid NOT NULL,
  "contactJid" varchar NOT NULL,
  "contactName" varchar,
  "contactPushName" varchar,
  "waStatusId" varchar NOT NULL,
  "type" varchar NOT NULL,
  "caption" text,
  "mediaPath" varchar,
  "mediaMimetype" varchar,
  "mediaOmitted" varchar NOT NULL,
  "omitReason" varchar,
  "backgroundColor" varchar,
  "font" integer,
  "postedAt" bigint NOT NULL,
  "expiresAt" bigint NOT NULL
);
```

### `templates`

```sql
CREATE TABLE "templates" (
  "id" uuid PRIMARY KEY NOT NULL,
  "sessionId" uuid NOT NULL,
  "name" varchar NOT NULL,
  "body" text NOT NULL,
  "header" text,
  "footer" text,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

### `webhook_delivery_failures`

```sql
CREATE TABLE "webhook_delivery_failures" (
  "id" uuid PRIMARY KEY NOT NULL,
  "webhookId" varchar NOT NULL,
  "sessionId" varchar NOT NULL,
  "event" varchar NOT NULL,
  "url" varchar NOT NULL,
  "idempotencyKey" varchar,
  "deliveryId" varchar,
  "attempts" integer NOT NULL,
  "lastStatusCode" integer,
  "lastError" text NOT NULL,
  "createdAt" timestamp NOT NULL
);
```

### `webhook_outbox_events`

```sql
CREATE TABLE "webhook_outbox_events" (
  "id" uuid PRIMARY KEY NOT NULL,
  "webhookId" uuid NOT NULL,
  "sessionId" uuid NOT NULL,
  "event" varchar NOT NULL,
  "idempotencyKey" varchar NOT NULL,
  "deliveryId" varchar NOT NULL,
  "payload" text,
  "state" varchar,
  "attempts" integer NOT NULL,
  "lastAttemptAt" text,
  "createdAt" timestamp NOT NULL
);
```

### `webhooks`

```sql
CREATE TABLE "webhooks" (
  "id" uuid PRIMARY KEY NOT NULL,
  "sessionId" uuid NOT NULL,
  "url" varchar NOT NULL,
  "events" text NOT NULL,
  "secret" varchar,
  "headers" text NOT NULL,
  "filters" text,
  "active" boolean NOT NULL,
  "retryCount" integer NOT NULL,
  "lastTriggeredAt" text,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

## `main` Connection Tables

### `agent_template_send_usage`

```sql
CREATE TABLE "agent_template_send_usage" (
  "id" uuid PRIMARY KEY NOT NULL,
  "agentId" uuid NOT NULL,
  "sessionId" varchar NOT NULL,
  "status" varchar NOT NULL,
  "reservationExpiresAt" timestamp,
  "consumedAt" timestamp,
  "createdAt" timestamp NOT NULL
);
```

### `agents`

```sql
CREATE TABLE "agents" (
  "id" uuid PRIMARY KEY NOT NULL,
  "name" varchar NOT NULL,
  "email" varchar,
  "teamLeaderId" uuid NOT NULL,
  "assignedSessionId" varchar,
  "templateSendLimit24h" integer,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

### `api_keys`

```sql
CREATE TABLE "api_keys" (
  "id" uuid PRIMARY KEY NOT NULL,
  "name" varchar NOT NULL,
  "keyHash" varchar NOT NULL,
  "keyPrefix" varchar NOT NULL,
  "role" varchar NOT NULL,
  "isPrimaryAdminKey" boolean NOT NULL,
  "teamLeaderId" uuid,
  "agentId" uuid,
  "allowedIps" text,
  "allowedSessions" text,
  "isActive" boolean NOT NULL,
  "expiresAt" timestamp,
  "lastUsedAt" timestamp,
  "usageCount" integer NOT NULL,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

### `audit_logs`

```sql
CREATE TABLE "audit_logs" (
  "id" uuid PRIMARY KEY NOT NULL,
  "action" varchar NOT NULL,
  "severity" varchar NOT NULL,
  "apiKeyId" varchar,
  "apiKeyName" varchar,
  "sessionId" varchar,
  "sessionName" varchar,
  "ipAddress" varchar,
  "userAgent" varchar,
  "method" varchar,
  "path" varchar,
  "statusCode" integer,
  "metadata" text,
  "errorMessage" text,
  "createdAt" timestamp NOT NULL
);
```

### `team_leaders`

```sql
CREATE TABLE "team_leaders" (
  "id" uuid PRIMARY KEY NOT NULL,
  "name" varchar NOT NULL,
  "email" varchar,
  "createdAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL
);
```

## Chat history controls

The data table chat_history_attempts uses a nullable unique active session key and indexes on sessionId plus started and on started alone. It stores quota and audit state independently of messages. See [operations](chat-history-operations.md).

## Session recovery records

Data migration 1798047200000 adds session_runtime_bindings keyed by browserId and indexed by attemptId. Each observed direct launch stores its session, process incarnation, fingerprint and binding time before launch. session_recovery_operations uses requestId for idempotency and stores the actor, reviewed revision, completion time, result, evidence and audit delivery flag. Neither table backfills historical attempts. Preserve both with the runtime ledger. See [recovery operations](session-recovery-runbook.md).
