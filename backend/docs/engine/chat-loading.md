# Chat loading and navigation

[Architecture](architecture.md) · [Workflow](workflow.md) · [QR pairing](qr-pairing.md)

## Incident on 23 December 2026

Docker logs recorded repeated Puppeteer protocol timeouts in `getChats` while the browser remained responsive. Nine chat-list requests finished in roughly 3.5 seconds after the stall. The logs contain no completed room history requests in that interval. They establish a sidebar bottleneck but do not measure browser paint time.

The library's full chat enumeration refreshes group metadata and can fetch missing messages per row. The live profile contained 169 chats including 60 groups. The dashboard could request the list on session selection, subscription confirmation and incoming events.

## Request workflow

| Component | Behavior |
| --- | --- |
| [Chats](../../../frontend/src/pages/Chats.tsx) | Share a pending list request for the selected session. Keep the sidebar visible on background refresh. Abort obsolete requests on session change or unmount. |
| [WwebjsChats](../../src/engine/adapters/wwebjs-chats.ts) | Check readiness and share a pending read for the same client. Read only loaded sidebar fields from WhatsApp Web. Fall back to the library if the collection API is unavailable. Release the pending promise on success or failure. |
| [Session service](../../src/modules/session/session.service.ts) | Apply existing session checks, timestamp ordering and pagination. |
| [Message hook](../../../frontend/src/hooks/useChatMessages.ts) | Fetch stored rows and WhatsApp history concurrently. Display the first nonempty slice while waiting. Merge both sources using the existing database precedence and media cap. Keep partial previews outside the completed query cache. |
| [API client](../../../frontend/src/services/api.ts) | Forward cancellation to fetch when the last observer leaves. This releases the frontend request. Server work already started can continue. |

Some sidebar previews can be empty when WhatsApp has not loaded the last message. Media previews use captions. Opening a room still requests its message history. No new storage or schema change is required.

## Managing chat media

An administrator with an unrestricted key can open **Infrastructure → Chat media**. Choose **Save Configuration** and restart the API when ready. The dashboard writes only the edited media fields to its existing `data/.env.generated` overlay. Host and project `.env` settings remain in control and appear read-only. These settings apply to every session.

1. Keep **Download incoming media** enabled to capture new attachments. The default timeout is 30 seconds, with four parallel downloads and a 50 MiB file limit. The size limit also affects sends.
2. Turn on **Load missing media on click** to retrieve individual files from a connected WhatsApp Web session. Open a conversation and click **Media**. Images, audio and videos appear in the conversation. Documents have a download link. WhatsApp may no longer have an older file. Retrieval skips disappearing and view-once messages.
3. Optionally enable **Archive chat media** to keep an additional copy in the configured file store. **Include sent media** extends archiving to outbound files. The default archive limit is 25 MiB per file. Recovered files are cached on the server only when eligible for archiving.
4. Leave retention at 0 to keep archives indefinitely. A positive value counts days from the message date. Cleanup still runs when new archiving is disabled. It removes the archived file and its reference. Message rows and their inline copies remain.

The server keeps history imports lightweight. The dashboard requests a single file with `POST /api/sessions/:sessionId/messages/:chatId/:messageId/media` only when the administrator has enabled the feature and a chat reader clicks the attachment. The server checks the session and chat, looks for an existing copy, then requests the exact message from WhatsApp Web if needed. The original GET endpoint only reads storage.

## Verification

Both production images built successfully. Three local authenticated list requests returned 169 rows in 121, 28 and 29 ms. For one already-read room the database returned zero rows in 16 ms and WhatsApp returned eight in 123 ms. These are API samples on one profile. They exclude network transit to the user's browser and rendering.

The [backend regression](../../src/engine/adapters/wwebjs-chats.spec.ts) checks concurrent reads, client replacement and fallback. The [dashboard regression](../../../frontend/src/pages/Chats.test.ts) holds history open, checks that the stored message is visible, unmounts the page and confirms cancellation. Run the frontend checks from the frontend directory with Node 24.

```powershell
node --experimental-strip-types --test src/pages/Chats.test.ts src/utils/chatMessages.test.ts src/utils/chatList.test.ts
```

After deployment verify the live browser and a successful list response even when the persisted session status says Ready. Stop active sessions cleanly before future container replacements. Never remove a profile lock while its owner may still be running. The previous API and dashboard images carry the local tag `before-chat-list` for rollback.
