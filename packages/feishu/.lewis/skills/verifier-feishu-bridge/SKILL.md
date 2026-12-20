---
name: verifier-feishu-bridge
description: End-to-end verification recipe for packages/feishu (ChatBridge + FeishuAdapter) without touching the production Feishu connection or ~/.lewis/daemon.sock
---

# Verifier: feishu bridge (end-to-end, isolated)

The bridge's only real surfaces are (a) the Feishu adapter outbound (chat messages /
cards) and (b) the daemon Unix socket. Never touch the production bridge, daemon
socket, or `~/.lewis/feishu-sessions.json`.

## Recipe (worked 2026-12-20)

1. **Fake daemon as a separate process** (`/tmp/<dir>/fake-daemon.mjs`): a
   `net.createServer` on `/tmp/<dir>/daemon.sock` speaking line-delimited JSON-RPC
   (`{id, method, params?, sessionId?}` in; `{id, result|error}` /
   `{method, params?, sessionId}` out). Session ids persisted in a state JSON so a
   SIGKILL + respawn = a real daemon restart. Control channel on stdin
   (`emit` / `forget` / `turnText` / `wakeUp`) acked on stdout.
   - `initialize` (no restoreSessionId) mints `sess-N`; with `restoreSessionId`
     answers `{sessionId}` only if the session exists, else JSON-RPC error
     `Session <id> not found on disk`.
   - `sendMessage` must emit `userMessageAdded`, `loadingChange {loading:true}`,
     `assistantMessageAdded` **before** replying, otherwise the bridge's
     `.then(() => !state.loading && endTurn)` safety net ends the turn at once.
2. **Harness** (`/tmp/<dir>/harness.ts`, run with
   `cd packages/feishu && ./node_modules/.bin/tsx /tmp/<dir>/harness.ts`; needs
   `{"type":"module"}` package.json next to it):
   - compose the same objects as `src/index.ts`: `DaemonRpcClient({socketPath, autoStart:false})`,
     `SessionStore(<tmp>/feishu-sessions.json)`, `ChatBridge`, `FeishuAdapter`.
   - **fake lark client** injected via `FeishuAdapter({client})`: record
     `im.message.create` (`msg_type` post/text/interactive) and `im.message.patch`;
     return `{code:0, data:{message_id}}`. Do **not** call `adapter.start()` (it opens
     a real WS long connection to Feishu).
   - ingress: `adapter.handleMessageEvent({message:{message_id, chat_id, message_type:"text",
     content: JSON.stringify({text})}})` — same path as the WS event.
   - outbound text for `sendText` is `msg_type: "post"`, text at `zh_cn.content[][].text`.
3. **Flows worth driving**: bind turn → SIGKILL daemon (only an active turn gets
   「本回合已终止」; idle chats stay silent) → respawn + next chat message (session
   restores silently; a missing session file falls back to a fresh session) → daemon-initiated `loadingChange(true)`
   with no active turn (background wake-up, must render without `sendMessage`) →
   user message during wake-up turn (force:true preemption) → daemon death mid
   wake-up turn (end-of-turn notice, partial text flushed).
4. **Gotchas**: an auto turn can open a process card that settles as
   "已中断"/"思考完成" — card creates/patches are extra outbox entries; assert on
   `post`/text messages, not the raw outbox. `/tmp/verify-feishu*` scripts are
   ephemeral: rebuild them from this recipe when gone.
