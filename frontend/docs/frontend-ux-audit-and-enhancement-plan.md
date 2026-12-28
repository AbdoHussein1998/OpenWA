# OpenWA frontend UX audit and enhancement plan

28 December 2026 · Working tree based on `7059524f`, including local edits · Design and implementation plan

**Start with session identification, Send visibility and draft preservation.** Even a five-letter session name can disappear, a closed navigation drawer can cover the composer, and trying a template can erase a reply. Fix those in the shared app before enabling additional embedding hosts. The recommended integration is the **whole role-authorized application in a responsive iframe**, with its own navigation and an optional compact header.

| Jump to | Decision or deliverable |
| --- | --- |
| [Evidence](#1-evidence-and-priorities) | Reproductions, screenshots, severity and limits |
| [Sessions](#2-sessions-and-assignment) | Card hierarchy, proxy action, ownership and recovery |
| [Chat](#3-chats-agent-and-templates) | Conversation, composer, template selection and draft safety |
| [Shared design](#4-shared-design-and-accessibility) | Sizing, color, accessibility, Arabic and Hebrew |
| [Page inventory](#5-page-by-page-backlog) | Login and all 14 authenticated pages |
| [Embedding](#6-embed-the-whole-application) | Host sizing, authentication, navigation, permissions and deployment |
| [Delivery](#7-delivery-and-release-gates) | Work order, tests and rollout |

## 1. Evidence and priorities

### Scope and method

I reviewed the route tree, role checks, page styles, shared controls, API and socket clients, and Nginx configuration. I built the current Vite frontend into a temporary directory, rendered it with Playwright in Chromium 160, and intercepted requests with synthetic fixtures. No real customer data, credentials, sends, assignments or production changes were used. Screenshots below show the **current UI**. The temporary CSS experiment is reported separately.

- Entry screens were sampled at desktop, tablet and phone widths. The core flows included 1440, 1280, 1024, 900, 768, 390 and 320 CSS px, plus a 560 × 480 cross-origin test frame. I checked Arabic on Sessions and Chats, dark mode on Sessions, and representative views across all five roles. These samples do not constitute a complete role × theme × locale matrix.
- Some screens used empty, disabled or failure states, including Logs, Plugins, Webhooks, API Keys, Proxies and Infrastructure. Fixture counts and service availability are illustrative. Live delivery, real proxy changes, QR pairing, external authentication, production headers, mobile keyboards, assistive technology and other browser engines still require validation.
- The [requested MCP Market entry](https://mcpmarket.com/tools/skills/ux-principles-1) returned an HTTP 429 checkpoint. I could not verify its author, version or exact checklist. I used the public [Weberswords UX Principles skill](https://github.com/weberswords/designer/blob/main/plugins/designer/skills/ux-principles/SKILL.md) and [companion checklist](https://github.com/weberswords/designer/blob/main/plugins/designer/skills/ux-principles/ux-principles.md) as a documented substitute, alongside [WCAG 2.2](https://www.w3.org/TR/WCAG22/). This is a heuristic review, not a conformance certification. Compare the original checklist to this backlog when accessible.

### Findings in order of impact

P0 blocks a core task or loses work. P1 creates material confusion, access barriers or integration risk. P2 improves consistency or efficiency. The embedding release has an additional security gate in section 6.

| ID | Priority and principle | Reproduce and observe | Required outcome |
| --- | --- | --- | --- |
| S1 | P0 · recognition | [1440 × 900](ux-audit/sessions1440.png), Admin, expanded sidebar. “Sales” needs 37 px and gets 11 px. At [1024 × 768](ux-audit/small.png), the grid needs 932 px in a 700 px container. The third card is cut off. | Full name readable before any action. All cards inside the content area. |
| C1 | P0 · operability | [900 × 600](ux-audit/input.png), open a conversation in Chats or Agent and type. The room ends at x=867. Send occupies x=857–905, leaving only 10 of 48 px inside. | Entire hit area remains visible and clickable, including with a template or attachment. |
| R1 | P0 · access | [Arabic, 390 × 844](ux-audit/rtl.png), fresh load, menu closed. The drawer spans x=−170 to 110. It covers Send at x=41–89 and part of the thread. | Closed navigation occupies zero visible pixels and receives no focus or clicks. |
| T1 | P0 · recovery | Type a draft, select a stored template, then cancel. The textarea becomes empty. Both selection and cancellation call `setMessageInput('')`. | Cancel restores the exact draft and caret in the same room. Explicit replacement is required to discard text. |
| S2 | P1 · action clarity | [Phone card](ux-audit/sessions390.png). “Assign / reassign” looks like text between status pills. A separate “Assignment” control handles people. | Distinct, clearly labeled proxy and people actions with context and confirmation. |
| T2 | P1 · hierarchy | [Picker](ux-audit/chatspick390.png) and [selected template](ux-audit/chatsselected390.png). An unlabeled-looking file icon opens a names-only select. The selected label runs into the name, variables look like unstyled fields and preview text scrolls out of sight. | Visible Templates label, searchable choices, separated fields and readable preview. |
| C2 | P1 · legibility | At 390 px the textarea is about 104 px wide. A three-line test draft needed 164 px of scroll height in 44 px of visible height. The requested 28 px Send SVG rendered only 10 px wide. | Growing input, stable text size, intrinsic icon width and sufficient contrast. |
| A1 | P1 · task priority | [Agent, 390 px](ux-audit/agent390.png). Five metadata cards and runtime controls precede chat. With a ready session, the composer bottom was about 1513 px down the page. | Ready agents land in a usable conversation workspace. Pairing and recovery take precedence when necessary. |
| D1 | P1 · permissions and feedback | [Viewer dashboard](ux-audit/viewer.png) offers Disconnect despite `canShutdownSessions: false`. The handler logs errors to the console. This is a UI mismatch. No server mutation was attempted. | Hide unauthorized actions and give authorized users visible progress and error recovery. |
| E1 | P1 · embedding | [560 × 480 test frame](ux-audit/frame.png). Send ends at y≈490 and the room at y≈506. At this height Sessions starts with summaries and no visible session. | Fit the frame, prioritize work, and keep controls reachable as the host resizes. |

**Why this escaped ordinary width checks.** At 1024 px the document itself still reported 1024 px. The grid overflowed inside a clipped main area. At 900 px the same happened inside the chat panel. Tests must inspect the actual grid, form, clipping ancestors and hit targets.

### Browser experiment

I injected temporary styles into the built page only. I gave each title its own wrapping row, used a 20rem minimum card track capped at 100% with a 1rem gap, switched the chat list and room to one pane below 720 px of panel width, split tools from text below 480 px of room width, and reversed the closed RTL drawer transform.

| Check | Current UI | Temporary result |
| --- | --- | --- |
| Session grid at 1024 px | 932 px required in 700 px | 700 px required in 700 px, two equal tracks |
| Four sample names, including an unbroken long name | Even “Sales” clipped | No heading overflow at any of nine widths |
| Textarea at 900 / 390 / 320 px | 64 / about 104 / 64 px | 322 / 286 / 216 px |
| Send center hit test | Clipped at 900 px and covered in Arabic on phone | Hit Send in English and Arabic at 320, 390, 560, 768, 890, 900, 1024, 1280 and 1440 px |

These results support the layout direction. The experiment used 800 px height and the existing icon controls. Recheck with labeled tools, enlarged text, short frames, template forms and the Agent shell. No prototype styles were saved to application source.

## 2. Sessions and assignment

### Fix the active card first

The grid is rendered inline in [Sessions.tsx](../src/pages/Sessions.tsx) around the `sessions-grid` block. Editing [SessionCard.tsx](../src/components/SessionCard.tsx) alone would miss this screen. [Sessions.css](../src/pages/Sessions.css) imposes four, three, two or one tracks by viewport width. The heading shares a flex row with [wrapping badges](../src/pages/SessionsSummary.css) and has a 180 px cap, no wrapping and ellipsis. More badges leave less room for the name.

Proposed card, shown for an administrator with a ready session and a managed proxy. Other roles see their permitted actions only.

```text
Cairo Customer Support – Evening Shift
[Connected]  [Agent assigned]

Phone          +20 100 000 0000
Last active    2 minutes ago
Proxy          Assigned          [Reassign proxy]
Team           Cairo Team        [Manage assignment]

[View details]    [Refresh status]    [More actions ▾]
```

1. **Make identity the first row.** Use an 18 px semibold heading, natural height, `min-inline-size: 0`, `overflow-wrap: anywhere` and `dir="auto"`. Remove the 180 px cap. Wrap the full name, including long unbroken names. Keep a short ID visible when needed to distinguish duplicates and expose the full copyable ID in details. No hover dependency.
2. **Make width a property of the grid.** Start with `repeat(auto-fit, minmax(min(100%, 20rem), 1fr))`, 16 px gaps and 16 px internal padding. Give children zero automatic minimums where needed. Wrap status and assignment below the title. Stack metadata and actions when a label plus value cannot fit. A narrow list with one item should keep aligned content and short line lengths.
3. **Keep the working set visible.** At 390 px the first card begins around y=726. Replace the three tall summaries with compact, labeled counts on narrow or short surfaces. Keep search and the active filter visible. Aim to show a complete first title and status within the first 400 px in the 560 × 480 frame.
4. **Put actions beside their subject.** Keep routine actions visible. Give Show QR, Start, Reconnect or Review recovery prominence when relevant. Put infrequent disruptive controls in a keyboard-accessible More actions menu with specific confirmations naming the session and consequence. Preserve `engineLoaded`, runtime state, restriction, pairing, recovery, restart, pending and authorization rules. Maintain [runtime controls](../src/components/SessionRuntimeControls.tsx) and [recovery dialog](../src/components/SessionRecoveryDialog.tsx) behavior during extraction.
5. **Consolidate after tests.** Extract a single maintained card or shared presentation component from the live path. Verify callers and tests before retiring any older variant. Reuse its identity/status treatment on Dashboard, Agent and assignment dialogs.

### Separate proxy changes from people changes

| User intent | Visible action | Interaction and completion |
| --- | --- | --- |
| Route a session through a proxy | **Assign proxy** for direct, **Reassign proxy** for assigned, **Check proxy** for unknown | Reuse [proxy state classification](../src/utils/proxyPolicy.ts). Style the existing Admin navigation link as a bordered secondary button, including hover, focus and pressed feedback. Preserve `/admin/proxies?session=<id>`. Use a native button if opening a dialog in place. |
| Change agent or team ownership | **Manage assignment** | Keep the existing capability-gated button and dialog. Show current agent and team, destination, conflicts and the effect of clearing a mapping. Name the confirm action **Assign agent** or **Transfer ownership**. |
| Work as a team leader | **Assign session** or **Reassign session** | Keep tenant-scoped operations in the Team Leader workspace. Display the current association next to the action. Separate Unassign from Delete. |

[Proxies.tsx](../src/pages/Proxies.tsx) currently reads the session parameter when an assign action opens. Surface the requested session immediately on arrival, show eligible destinations and explain disabled registry, capacity, offline-only, legacy and pending states. Revalidate the session before commit. Preview restart impact, prevent duplicate submission, show pending and terminal results, then return to the same card with filters, scroll and focus restored. Visiting the link must never change a route assignment by itself.

**Acceptance** — Test duplicate names, mixed Arabic/Latin names, unbroken IDs, unavailable assignment data, QR, connecting, ready, disconnected with a loaded engine, failed, restricted and recovery-required states. Given two similarly named sessions, users can identify the right one and distinguish the two assignment workflows before clicking. Rejected changes keep their selection and an inline recovery message.

## 3. Chats, Agent and templates

### Give the conversation the available space

[Chats.css](../src/pages/Chats.css) combines a 320 px list, fixed viewport deductions, clipped overflow and an expanded-navigation exception ending at 889 px. Its comment budgets 244 px. The current form needs **316 px** with Templates visible — three 36 px tools, four 12 px gaps, a 64 px field, 48 px Send and 48 px side padding. A 254 px room cannot fit this row. Simply moving the breakpoint would repeat the problem when a label, tool or sidebar changes.

| Available space | Proposed behavior |
| --- | --- |
| Chat panel ≥720 px | Two panes. List around 280–320 px and flexible room. Preserve the selected conversation and scroll when the host changes size. |
| Chat panel <720 px | One pane. Opening a room replaces the list. Back restores search, tab, selection and scroll. Keep Channels and Status reachable. |
| Room ≥480 px | One composer row if all translated tools and a useful text field fit. Fall back to two rows when content grows. |
| Room <480 px | Compact toolbar above a wide textarea and Send. Keep Templates labeled. Keep attachment and emoji accessible without dragging the page sideways. |
| Short host or open keyboard | Condense page heading and search, keep recipient and back action, place history details behind an expandable control, and let only the transcript scroll during normal chat. Use a dedicated sheet for long forms. |

Use container queries on the panel and room, independent of the 260/72 px app navigation. Use a grid or flex chain with `min-block-size: 0` through each ancestor, a bounded header, flexible transcript and intrinsic footer. Replace competing `100vh` deductions in Chats and the 500/560 px minimums in [Agent.css](../src/pages/Agent.css) with the space supplied by the shell. Use dynamic viewport units for the standalone outer shell and the frame's own viewport in embedded mode. Account for safe-area insets. Keep the latest message visible when the composer grows if the user was at the bottom. Preserve the reading position when older messages load.

- **Room header and history.** Put name and phone first. Move raw chat IDs to details with Copy. Keep the current session identifiable when the list is hidden. Use one compact history row with remaining allowance, cooldown, partial history, reconnect and retry feedback. Retain the actual limits in [ChatHistoryActions.tsx](../src/components/chats/ChatHistoryActions.tsx). Never imply that a local cache is complete.
- **Thread.** Use readable 15–16 px text, moderate line length, clear incoming/outgoing alignment, visible time and delivery status, and a quieter background. Wrap long URLs, isolate bidirectional content, reserve media dimensions and provide load/retry actions. Show new-message count when scrolled up. Keep reply, reactions and attachment actions available on focus and touch.
- **Agent.** For ready sessions, condense identity, session, connection and quota to one header with expandable details. Move runtime management behind a labeled disclosure. For unassigned, pairing or failed sessions, lead with the appropriate recovery task. Keep the assigned-session restriction and clear old conversation state when reassigned.

### Composer behavior

Implement once in [ChatComposer.tsx](../src/components/chats/ChatComposer.tsx) for [Chats](../src/pages/Chats.tsx) and [Agent](../src/pages/Agent.tsx). Keep existing per-room draft ownership in the parent where applicable.

```text
[Attach]  [Emoji]  [Templates ▾]
┌──────────────────────────────────────┐
│ Can I confirm the new delivery time? │ [Send]
│ Tomorrow after 3 pm works for us.    │
└──────────────────────────────────────┘
```

1. Keep the existing textarea. Auto-grow from one line to six or about 30% of available height, whichever cap is smaller, then scroll internally. Recalculate after typing, paste, width change, draft restore and send. Use 16 px text, 1.4–1.5 line height, a 44–48 px minimum, modest corners, comfortable padding and a clear focus ring. Give the field a programmatic name independent of its placeholder.
2. Preserve Enter for newline. Add Ctrl/Cmd+Enter to send and show the shortcut in help. Respect IME composition and touch keyboards. Keep the explicit Send control. Remove inherited `0.6em 1.2em` padding from circular icon buttons, set a nonshrinking 22–24 px SVG and use a high-contrast foreground. Name Cancel reply, Remove attachment, Attach and Emoji for assistive technology.
3. Give reply, attachment and template modes distinct, bounded previews. Show filename, size, upload state or quoted author as appropriate. Keep Remove and Cancel reachable. Opening one picker closes the other. Close on Escape and return focus to its trigger.
4. The current manual flow clears the draft before confirmation. Retain an in-memory retry snapshot per actor, session and chat. On failure offer Restore/Edit and Retry, preserving newer typing. Reconcile pending messages with socket echoes. For ambiguous delivery, check status before resending. Never replay automatically on reconnect. Remove sensitive state and revoke object URLs on logout or access loss.

### Templates from selection through send

The current trigger already has an accessible label. The visible glyph resembles a document. The picker is a native select, and the selection and variable classes lack dedicated styling. Give these states the same spacing, color and focus treatment as other forms.

1. Show a high-contrast secondary **Templates** button with icon, disclosure indicator, expanded state and controls relationship. Keep its label in the compact toolbar. Explain restrictions near the control when replying, attaching, sending or lacking permission.
2. Open a bounded popover on wide screens or an accessible sheet on small screens. Show active session, search by name/body, a short preview and variable count. Support keyboard navigation, Escape and focus return. Differentiate loading, unavailable, no templates and no matches. Offer Create template only to roles that can manage templates.
3. Selecting a template enters a separate preview mode. Keep the original draft untouched in memory. Cancel restores it. **Use as editable text** explicitly replaces the draft after confirmation if needed. After successful template send, offer **Restore previous draft** for that chat instead of silently repopulating Send.
4. Render labeled fields for each placeholder and a wrapping live preview with header, body and footer. Check missing values against the server contract. Flag unresolved tokens before sending and focus the first required field. Keep the preview readable without scrolling a one-line textarea. Show the recipient and a distinct **Send template** action.
5. Preserve the existing stored-template identity, `templateId`, variables, send endpoint, access controls and rolling Agent quota. A quota rejection must preserve values and show retry timing inline. Keep reply and media incompatibility explicit. No automatic conversion to manual text or duplicate optimistic bubble.

**Acceptance** — Test a multiline draft → pick → fill → cancel → restore, room switch and return, explicit conversion, offline failure, slow send, repeated click, quota refusal, successful socket echo, attachment removal and reply cancellation. At 320 × 568 and 560 × 480, users must be able to reach the last field, preview, cancel and send with the keyboard open.

## 4. Shared design and accessibility

Keep the current teal, navy, light surfaces, dark mode and Lucide icons. Make the page title, working object and next action easy to scan. Start in [App.css](../src/App.css), [index.css](../src/index.css), [Layout](../src/components/Layout.tsx), [Layout.css](../src/components/Layout.css) and [PageHeader](../src/components/PageHeader.tsx). Consolidate tokens and shared control styles before removing local overrides.

| Area | Findings and design specification | Verification |
| --- | --- | --- |
| Hierarchy | Several mobile pages stack three or four full-size metrics before work begins. Use a compact summary strip or disclosure. Keep one primary action in the header. Move optional explanatory copy to contextual help on short surfaces. | The first actionable record or task is visible at 390 × 844 without scrolling through summaries. |
| Typography | Use relative units. Start with page titles 24–30 px, section headings 18–20, card titles 16–18, body 14–16, input text 16 and supporting text 12–14. Reserve uppercase for short labels where appropriate to the language. Avoid tiny gray labels for important values. | Check 200% text resize, browser zoom and text spacing. Keep content and focus visible at a 320 CSS px layout width. |
| Spacing and controls | Use a 4/8/12/16/24/32 px scale. Use 12–16 px page padding on small surfaces, 24–32 on large ones, 8–12 px control gaps and consistent card radii. Standardize primary, secondary, quiet, destructive and icon controls. Avoid global button padding affecting compact icons. | Test normal, hover, focus, pressed, busy, disabled and failed states. Aim for 44 × 44 px touch targets. Check the 24 × 24 px AA minimum and its spacing and other exceptions individually. |
| Color | White against the base teal `#1abcbc` is about 2.34:1. Check Connect, Send and selected controls. Use the existing dark `--text-on-primary` on teal, about 7.54:1, or a tested darker fill. Muted `#657b87` on white is about 4.43:1. Adjust small text and [dark assignment pills](ux-audit/dark.png). | Measure final composited colors in light, dark and system themes. Require 4.5:1 normal text, 3:1 large text and 3:1 for essential non-text cues. Include text or icons for status. |
| Navigation and RTL | Layout uses <768 px, several styles use ≤768 px and the mobile drawer always translates left. Align the shell boundary, use logical insets/margins and close toward the correct edge. Make closed content inert. Mirror directional arrows. Use bidi isolation for phone numbers, IDs and URLs and auto-direction for message bodies. | At 767, 768 and 769 px, test resize with the drawer open and closed. Trap focus only in the open modal drawer, close on Escape and return focus to the opener. Check Arabic and Hebrew, including mixed-language messages. |
| Forms and overlays | Retain the shared [Modal](../src/components/Modal.tsx) focus trap and restore behavior. Keep actions reachable in short dialogs. Label search and filter controls, add field-specific errors and retain values. Review keyboard movement and announced selections for custom selects and chat tabs. | Tab and Shift+Tab through all actions. Enter/Space activate appropriate controls. Focus is visible and unobscured. No keyboard traps. Test with NVDA and VoiceOver. |
| Feedback | Reuse the Infrastructure retry treatment for persistent failures. Keep low-stakes success toasts brief. Distinguish initial load, empty, no matches, partial, stale, offline, forbidden and failed states. Reserve space for asynchronously loaded rows and media. | Announce concise updates through status regions, avoid announcing each streamed row, honor reduced motion and test forced colors. Retry maintains context. |
| Language and brand | Arabic screenshots contain English summary and assignment text. Login, navigation, browser title and empty states show different product names. Confirm approved branding before changing it. Move visible hardcoded text and fallback-only labels into the localization resources. | Run translation parity for all 13 locales and review actual Arabic/Hebrew meaning, long German labels, plural forms and fallback text. Verify the selected theme when the OS preference differs. |

These are product sizing proposals. Accessibility checks follow [WCAG 2.2](https://www.w3.org/TR/WCAG22/), particularly 1.4.3, 1.4.10–12, 2.1.1, 2.4.7, 2.4.11, 2.5.8, 3.3.1–2 and 4.1.3.

## 5. Page-by-page backlog

Use [App.tsx](../src/App.tsx) and [roleAccess.ts](../src/utils/roleAccess.ts) as the navigation inventory. Preserve the legacy `/spg-agents` redirect to `/agent` and role-home fallback for unknown paths. Each row includes an acceptance check for the implementation.

| Page | Priority and current evidence | Planned change and acceptance |
| --- | --- | --- |
| [Login](../src/pages/Login.tsx) · unauthenticated | P1 · Key entry, language and remember choice are visible. Product identity varies by screen. | Add a clear sign-in heading, explain device persistence and provide distinct invalid-key, offline and expired states. No blank screen if storage is blocked. Keep secrets masked and out of host navigation. |
| [Dashboard](../src/pages/Dashboard.tsx) · `/` | P1 · Four stacked metrics, secondary session names, generic View destination and Viewer Disconnect. | Lead with active issues, compact metrics and session names. Link View to the selected session. Gate Disconnect on shutdown capability and state, confirm the target and display failures. Offer chart text summaries and distinguish unavailable data from zero. |
| [Sessions](../src/pages/Sessions.tsx) · `/sessions` | P0 · S1, S2 | Deliver section 2. Users can identify and act on the correct card without hover or sideways scrolling. |
| [Chats](../src/pages/Chats.tsx) · `/chats` | P0 · C1, C2, T1, T2, R1 | Deliver section 3, including list, room, global and local search, Channels, Status, media and history. Back preserves the active session and list position. |
| [Agent](../src/pages/Agent.tsx) · `/agent` | P0 · Shared Send and template defects, plus A1 | Prioritize the assigned room. Verify unassigned, pairing, ready, quota-limited and reassigned states. No session switcher or stale messages after reassignment. |
| [Team Leader](../src/pages/TeamLeader.tsx) · `/team-leader` | P1 · Table measured 1533 px inside 354 px on phone and 1114 px at desktop. Actions are far from identity. | Compact summaries. Keep name, assigned session, quota and actions together in narrow rows with expandable details. Ensure assignment and credential actions remain distinct and reachable. |
| [Agents](../src/pages/AdminAgents.tsx) · `/admin/agents` | P1 · Desktop table needed 1405 px in 1114 px. Four summaries precede inventory on phone. | Pin identity and actions where helpful. Reuse mobile record views, show selected count and destination before bulk moves, and expose stale mappings. Viewer remains read-only. |
| [Team Leaders](../src/pages/AdminTeamLeaders.tsx) · `/admin/team-leaders` | P1 · Repeated tall metrics and multi-resource management dialogs. | Prioritize searchable inventory. Separate agents and sessions, show transfer impact and require explicit review before retirement. Confirmations stay reachable in a short frame. |
| [Proxies](../src/pages/Proxies.tsx) · `/admin/proxies` | P1 · Disabled registry sampled. Requested session is consumed inside assignment. | Carry the session label into the destination, explain eligibility and show operation progress. Test disabled and enabled registries, failure recovery and return to the original card. |
| [Templates](../src/pages/Templates.tsx) · `/templates` | P1 · On phone the list, creation form and preview occupy one long sequence. | Label session scope, separate browse and edit on narrow panels, and share preview/variable rendering with chat. Preserve edits on errors and warn on unsaved session switches. Verify read-only roles. |
| [Message Tester](../src/pages/MessageTester.tsx) · `/message-tester` | P1 · Twelve message types compete above the content field. | Group frequent and additional types, preserve entered values, show recipient and session before sending and highlight live/bulk impact. Keep response status and copyable sanitized details together. |
| [API Keys](../src/pages/ApiKeys.tsx) · `/api-keys` | P1 · Empty inventory and long role reference sampled. | Put role explanations by the selector. Separate reveal/copy from reissue and revoke. Explain one-time visibility and show expiry or scope. Verify sensitive values never enter host events. |
| [Webhooks](../src/pages/Webhooks.tsx) · `/webhooks` | P2 · Empty state sampled. Configuration includes event selection, filtering and testing. | Group endpoint, scope and filters. Wrap long URLs, summarize rules and show test outcomes beside the endpoint. Test failed validation without losing the form. |
| [Audit Logs](../src/pages/Logs.tsx) · `/logs` | P2 · Empty state and disabled export sampled. | Keep applied filters visible, distinguish no records from no matches, explain disabled export and open long details in a keyboard-accessible panel. Preserve filters on return. |
| [Infrastructure](../src/pages/Infrastructure.tsx) · `/infrastructure` | P1 · Retry state rendered. Configuration, browser management, restart and operational logs reviewed in source. | Add section navigation, dirty indicators, save/restart impact and sticky actions that never cover focus. Keep live logs in a bounded region with pause and follow controls. Verify uploads, log streams and restart recovery inside the frame. |
| [Plugins](../src/pages/Plugins.tsx) · `/plugins` | P1 for embedding · Empty catalog sampled. Config editors use nested sandboxed frames. | Clarify extension versus browser driver installation. Gate Infrastructure links by capability. Check install progress, settings validation and nested editor resizing. Keep plugin messaging isolated from the outer host. |

For dense tables, preserve tabular comparison on wide screens. When two-dimensional scrolling is essential, contain it in a named keyboard-scrollable region with a visible cue. Provide a details view that exposes the row's identity and actions together on narrow screens.

## 6. Embed the whole application

### Current boundary and recommended architecture

[STATUS.md](../../STATUS.md) records a local iframe rendering check and unverified parent login continuity. [Nginx](../../nginxconfig/nginx.conf) currently sends `frame-ancestors 'self' http://localhost:3000`. [server.mjs](../server.mjs) serves static files and SPA fallback. Nginx owns the deployed CSP and nonce injection. The synthetic frame verified layout only and did not use the production proxy.

**Recommendation** — deploy the existing SPA at the root of a dedicated HTTPS origin, for example `https://openwa.example.com`, and put it in a titled iframe in each approved application. Keep the existing routes, API proxy and WebSocket endpoint on that origin. This preserves CSS isolation and independent deployment. It also avoids requiring a subpath rewrite. The example domains and dimensions are proposals pending an actual host inventory.

| Concern | Contract |
| --- | --- |
| Scope | All routes permitted to the authenticated actor remain available. Default to full internal navigation. A compact mode removes repeated branding and explanatory chrome while retaining navigation, current context, language, theme, help and sign-out. Always keep standalone access. |
| Size | The host supplies a definite block size and a flexible width. The frame fills that slot. Give flex/grid ancestors zero minimum sizes. Design for 320 px width, test 560 × 480 and 800 × 600, and offer Expand or Open separately for cramped hosts. Avoid mutually recursive content-height resizing. |
| Routing | Retain BrowserRouter, deep links, refresh and existing session links. A proposed `embed=1` flag controls presentation only. Keep that state across internal navigation and reload. A direct URL must still pass all route and backend checks. Define Back behavior with the host and avoid duplicate history entries. |
| Identity | Never trust role, team, tenant or session access supplied by the parent. Resolve permissions on the server. Use the existing Agent and Team Leader homes. Make unauthorized deep links recover gracefully without revealing other tenants' resources. |
| Preferences | Allow a small validated set of theme, locale and density values. Localize accessible names and apply direction inside the frame. Keep host preferences separate from standalone settings. Do not accept arbitrary host CSS, HTML or script. |
| Focus and failures | Give the iframe a descriptive title. Keep child dialogs and keyboard shortcuts scoped to the child. Return focus after closing dialogs. Provide host-side loading, timeout, Retry and Open separately states. A rejected frame may never execute child code. |

Proposed host markup after the integration is enabled. The host is responsible for the surrounding layout and its own accessible fallback link.

```html
<div class="openwa-slot">
  <iframe title="OpenWA workspace"
          src="https://openwa.example.com/?embed=1"
          referrerpolicy="strict-origin-when-cross-origin"></iframe>
</div>
```

```css
.openwa-slot { block-size: 100%; min-block-size: 0; min-inline-size: 0; }
.openwa-slot > iframe { display: block; inline-size: 100%; block-size: 100%; border: 0; }
```

If a host requires a path such as `/openwa/`, schedule a separate compatibility pass for Vite base, router basename, favicon/assets, 401 redirects, SPA fallback, API and socket paths, and reloads from nested routes. Keep the dedicated-origin option as the first delivery target.

### Host trust, authentication and session lifetime

1. **Configure allowed parents per environment.** Inventory exact scheme, domain and port for every ancestor. Generate the response-header `frame-ancestors` list from reviewed deployment configuration. Keep localhost in development. Deny unlisted parents, avoid wildcard access, and preserve all existing CSP directives and nonce substitution. Configure each parent's `frame-src` to permit the child. Check actual edge headers for conflicting CSP or X-Frame-Options. CORS governs different behavior. See [MDN frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors).
2. **Separate framing from sign-in.** First support sign-in inside the trusted frame with an explicit in-memory session option. Disable persistent Remember me for embedded mode by default. Today [authStorage.ts](../src/utils/authStorage.ts) reads session/local storage, [main.tsx](../src/main.tsx) reads theme before render, and role, i18n, theme and chunk recovery also touch storage. Guard access and provide in-memory fallbacks. Prevent silent reuse of a different standalone identity. Test with blocked and partitioned storage. See [MDN third-party cookies](https://developer.mozilla.org/en-US/docs/Web/Privacy/Guides/Third-party_cookies) and [OWASP browser storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/HTML5_Security_Cheat_Sheet.html).
3. **Offer SSO as a separate backend integration.** Where seamless login is required, agree the identity provider and actor mapping with the host owner. Use a standard server-mediated flow with a short-lived, single-use grant bound to the approved host, intended child, user, tenant and frame instance. Redeem it with the backend. Reject expired or replayed grants. Prefer a same-site server session where feasible, with secure cookie attributes and CSRF protection. For cross-site restrictions, support an approved reauthentication flow and a usable standalone fallback. Never put a reusable API key in an iframe URL, host script, analytics, logs or messages.
4. **Centralize the credential lifecycle.** Update [App.tsx](../src/App.tsx), [API helpers](../src/services/api.ts), [socket authentication](../src/hooks/useWebSocket.ts), downloads, uploads and log streams together. Today 401 navigates to `/` and sockets read the stored key. Embedded expiration should clear sensitive UI and prompt reauthentication in context. Handle 403 as denied access where appropriate. On logout, revocation or actor change, cancel requests and subscriptions, clear role, query cache, drafts, previews and media, then reconnect only under the new identity. Preserve standalone behavior.
5. **Review powerful features with each host.** Verify clipboard, upload/download, media, external links, QR and plugin editors. Grant only necessary browser permissions. Preserve the plugin editor's sandbox, opaque origin handling, CSP and secret redaction. Verify all privileged pages with authorized users before declaring full-app parity.

### Optional parent messaging

Basic framing can work without a messaging bridge. Add a versioned bridge only for coordinated navigation, preferences, login and lifecycle. Require an exact target origin, check both `event.origin` and `event.source`, validate a closed schema and bind requests to the current frame instance. Separate these events from the nested plugin protocol. See [MDN postMessage guidance](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage).

| Direction | Proposed messages | Constraints |
| --- | --- | --- |
| Host → child | `init`, `setPreferences`, `navigate`, `logout` | After load, host initiates with version and request ID. Accept approved preferences and route identifiers only. No arbitrary URL, mutation or role override. |
| Child → host | `ready`, `routeChanged`, `authRequired`, `signedOut`, `error` | Acknowledge validated initialization, correlate requests and suppress navigation loops. Send route names and safe codes only. Exclude query strings, customer records, credentials, message content, QR data and raw errors. |

Use a host timeout with retry for missing readiness. Ignore unknown types, stale replies and messages from sibling or nested frames. Remove listeners on unmount. An approved parent still needs a trusted deployment and a security review because it surrounds sensitive controls.

## 7. Delivery and release gates

### Implementation sequence

| Order | Work package and lead | Completion gate |
| --- | --- | --- |
| 0 | Frontend + QA · Capture fixtures and failing browser tests for S1, C1, R1, T1, D1 and E1. Platform team inventories hosts and sign-in needs in parallel. | Reproduce current failures with synthetic data. Capture a standalone baseline and a host fixture. |
| 1 | Frontend · Fix the RTL drawer and shell boundary, session grid/title, viewer controls, composer width and Send padding. Guard draft loss immediately. | All P0 reproductions pass with expanded and collapsed navigation. No role or recovery controls regress. |
| 2 | Design + frontend · Shared action styles, contrast, proxy/people workflows, Agent header, transcript, growing input and full template interaction. | Complete the representative tasks below in English and Arabic, including failure and cancel paths. |
| 3 | Frontend + localization · Apply the shared components to the remaining pages, beginning with high-use inventories and high-impact admin actions. | Every section 5 row has desktop and compact evidence. Verify keyboard, locale parity and read-only behavior. |
| 4 | Platform + frontend + backend · Build the host fixture, compact shell, allowlist and storage-safe sign-in. Add optional bridge and SSO only where needed. | Approved and rejected origins behave correctly through real staging Nginx. Full permitted route set, login, refresh, reconnect, sign-out and account switch verified. |
| 5 | QA + product · Pilot one approved host and standalone users. Review observed task completion, then enable hosts individually. | No open P0 items, unauthorized UI actions, lost drafts in tested flows or unresolved security gates. Record any remaining P2 items with owners. |

### Verification matrix

- **Automate geometry.** Add a Playwright browser suite to the frontend test workflow alongside existing Node tests. At 320, 360, 390, 560, 600/601, 767/768/769, 889/890, 900, 1000/1001, 1024, 1280, 1400/1401 and 1440 px, compare content and scroll widths within one pixel. Exempt documented internal scrollers only. Check heading text and actual overflow. Assert that the entire Send rectangle is inside its clipping ancestors and its center and inset corners hit the button. Include 480, 568, 600 and 900 px heights and live host resizing.
- **Cover roles and real content shapes.** Admin, Operator, Viewer, Team Leader and Agent. Use empty, single, many and stale records, long translated labels, duplicate names, unbroken IDs, RTL, long messages, broken media, multiple variables, 403/429/5xx, timeouts and reconnects. Compare light, dark and system screenshots. Test direct entry and in-app navigation to catch stylesheet ordering issues.
- **Exercise real interaction.** Chromium, Firefox and WebKit, then actual Android and iOS keyboards, landscape, zoom, keyboard-only navigation and screen reader checks. Include resize during typing, modal focus restoration, clipboard failure, downloads, nested plugin settings and sign-out with a second actor. Automated accessibility checks supplement manual review.
- **Check isolation.** Test approved same-site and cross-site hosts, an unapproved host, a disallowed ancestor, missing storage, expired credentials, stale messages and two open frames. Confirm server-side isolation for HTTP and socket events and no sensitive data in the parent. Test standalone refresh and login again after disabling embedding.
- **Run repository checks** from `frontend/` during implementation — `npm run typecheck`, `npm test`, `npm run i18n:check`, `npm run lint` and `npm run build`. Archive browser screenshots and traces for failures with synthetic data. The current audit ran the Vite build and browser probes only.

### Usability sign-off and rollback

Observe an administrator identifying two similarly named sessions and changing only the intended proxy, a team leader reassigning a session, an agent composing a multiline reply and cancelling a template, and a viewer inspecting status. Repeat in a narrow host and in Arabic. Record completion, wrong-target attempts, lost text, unnecessary scrolling and requests for help. Require zero wrong-target commits, lost drafts and blocked core actions in the release scenarios. Compare task time with the baseline before setting performance targets.

Ship layout changes independently from the embedding configuration. Keep a per-host rollout switch and the previous reviewed header configuration. If a host fails login, leaks context or breaks navigation, disable that integration, revoke affected embedded sessions and restore standalone access. Recheck response headers and logout before re-enabling. Production host origins, identity provider, approved branding and any required subpath remain deployment decisions.
