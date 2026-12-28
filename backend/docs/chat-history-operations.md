# Chat history deployment

This rollout requires the data migration 1798043600000-AddChatHistoryControls. It does not change the main database. Run migrations once using the same configuration and artifact as the service. Never use schema synchronization to replace migrations.

## Before enabling the UI

1. Back up both databases and verify restoration in staging. Check the migration list with `npm run migration:show:prod` in backend. Investigate any unexpected pending migration before running `npm run migration:run:prod`. Inspect the migration list again.
2. Deploy all API workers before the UI. Verify the data table and three indexes. Check GET window as a scoped reader and GET history-actions as an Operator. Verify a Viewer receives 403 for manual actions and a scoped Operator cannot read another session.
3. Test two tabs on an isolated session. Verify 300 stored rows appear, an Older action returns at most 500 more, another chat waits three minutes, Refetch requests 300 and previous rows remain. Repeat after restarting staging. Confirm no webhook replay. Check application and proxy timeouts against the 60-second HTTP wait. Review memory on media-heavy pages, keyboard access, RTL and scroll position.
4. Confirm upstream account state and release gates in STATUS.md. Never use a production account for load tests.

## Interface

Under `/api/sessions/:sessionId/messages/:chatId`, GET window is stored-only. POST window/fill is an automatic short-window backfill. GET history-actions reports shared deadlines in epoch milliseconds. POST history-actions/older takes a stored message UUID as cursor. POST history-actions/refetch takes an empty object. Both manual actions require Admin or Operator. A 409 can mean busy or stale cursor. Refresh status before trying again. A 429 gives a retry delay. A timeout can outlive the HTTP connection and still costs a slot.

Only the new dashboard routes use these controls. Existing live history, plugin and agent-tool contracts remain independent. A provider request may internally issue multiple reads. No blocking guarantee. Baileys only serves stored pages. The current live ceiling is 2,000. Media relies on previously stored bytes.

## Operations and rollback

Inspect chat_history_attempts by sessionId and started. Restrict access to this table because it contains chat identifiers. The actor is an API key ID. Check action, outcome, requested depth, returned count and lease expiry. Normal lease duration is 120 seconds with a 30-second renewal. Expired work is reclaimed on the next attempt. Completed records older than seven days are pruned in batches on subsequent operations.

An upstream status 429 pauses the session. Keep it paused until an administrator verifies the provider has cleared the restriction and the engine is healthy. During maintenance verify no live work remains, record the operation ID and approval, and conditionally update only the matching paused row by ID and active session, setting active to NULL and outcome to reviewed. Verify exactly one row changed. Never reset timestamps or delete quota records to clear a pause. Account restrictions reported by the session store must clear independently.

Roll back UI first, drain requests, then restore prior APIs. Leave the additive table intact for quota continuity. A migration revert discards the attempt ledger and requires a separate approved backup and recovery window.
