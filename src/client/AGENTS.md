# Legacy client bridge

This directory adapts OmO's legacy SDK calls and events to native OpenCode session APIs.

## Transport and reload

- Keep SDK construction and transport in [`createClientBridge`](./index.ts). The SDK's fetch
  routes requests in process. Keep `http://omsago.invalid` as its internal origin for older
  bridge versions that still require it during reload handoff.
- Keep `input.serverUrl` separate. Its loopback returns legacy 404s so OmO's own fetch client
  falls back to the plugin SDK. Don't serve SDK routes on that listener.
- Keep route and observer handoff and loopback leases keyed by directory across reloads.
  `stop()` ends event delivery but leaves requests routable. After `close()`, old clients
  forward later requests to an open bridge for that directory or fail with 503 after the
  handoff window. The loopback lease can outlive the closed bridge during that window.
- OmO keeps every legacy client it was given, so build the transport and anything else in
  `input` outside `createClientBridge`'s scope; after `close()` the transport reaches only the
  hand-off route. `stop()` and `close()` run every teardown step and rethrow the first failure.
  Clear session state only in `close()`.
- `close()` parks the adopted children from `IdleHolds.handOff()` as plain data under the
  versioned hand-off key for `successorMs`; the next bridge in the same directory claims them in
  `start()` and restores only children it finds under the same parent. A bridge without OmO's
  notices claims nothing, and one that fails to start or stops before it restores parks what it
  claimed again for the time left. A started bridge registers under the versioned claimers key
  and takes a hand-off parked again later if it was handed on before that bridge started; it
  stops claiming at the start of `stop()` and `close()`.

## Requests and session status

- Add only operations the bridge can translate in [session-routes.ts](./session-routes.ts).
  Keep accepted fields explicit in the strict body schemas in [requests.ts](./requests.ts).
  Malformed bodies return 400; unsupported operations return 501.
- [discovery.ts](./discovery.ts) lists agents with the tuning the bridge was started with, as
  OpenCode v1 did: `temperature` and `topP` apart, every other setting in `options`.
- `GET /session/status` rejects when its listing fails, as the todo route does for an unknown
  list: OmO reads a resolved error body as no statuses.
- Keep retry, held idle, and background waits distinct in [sessions.ts](./sessions.ts).
  Retry status applies only while native execution is busy. A child held for OmO's notice
  can report idle before the native turn ends; a session waiting on its own background
  work stays busy to OmO. Don't treat another session's work as a reason to keep it busy.
- An abort of a held child claims the hold instead of interrupting the native turn.
  Keep the waits for the claim and the parent's notice bounded.
- Link a background child to its OmO task before OmO claims it idle. Task metadata and a
  `call_omo_agent` result that names a session link through `IdleHolds.link`, which keeps the
  link until the bridge adopts that session and hands it on with the child; a `Session ID: pending`
  result queues its task instead. Never link by description: twins share one. In
  [notices.ts](./notices.ts), a retrying notice also matches a description followed by
  ` via <source>`; other notices match it exactly or by `description [`.

## Events, prompts, and messages

- In [events.ts](./events.ts), scope delivery by the session's location directory, including
  moves, and list only this location's sessions. Open the live subscription before seeding or
  reconciling snapshots. For the current busy execution, queued live retry transitions take
  precedence over snapshot recovery. Seed snapshots silently, reading only busy sessions, at most
  four at once; reconcile after stream gaps without repeating settled idles.
  Preserve lifecycle order and emit message diffs before settling events.
- A failed or slow seed doesn't fail startup. It retries from the queue, and until one succeeds a
  resync runs as a silent seed. One session's failed read or lookup retries that session alone,
  and a failed todo checkpoint removal is only logged; neither ends the resync or delivery.
- A subagent watch never waits past `watchMs` and never rejects for a stop or an abort: it answers
  the unchanged or current snapshot. Until a seed succeeds it answers like `subagents`, and the
  seed's success changes the cursor of every watch held for it.
- The host never stores text, reasoning or tool-progress fragments, so a batch of only fragments
  reads nothing. Relay text and reasoning as `message.part.delta` only to the part the latest
  snapshot shows open under the fragment's own ordinal, and progress as the running tool part
  with its metadata replaced. A snapshot can be ahead of the stream; never fall back to the last
  open part. Keep that content out of the diff baselines, which hash durable parts only, and drop
  fragment tracking at a resync, a settle, a deletion, a move away, or a batch it can't read.
- A session's first diff after the seed skips records settled before the seed ran. For a busy
  session whose seed read failed, that is its last idle, not `time.updated`.
- In [prompts.ts](./prompts.ts), return an empty 204 for async prompts after admission
  handling. Synchronous prompts wait and return a projected assistant message tied to the
  admitted user message, not a native admission record.
- Keep prompt overrides in the user record's `omsago.client` metadata. In [state.ts](./state.ts),
  resolve and consume them per primary turn so a queued prompt can't change an earlier request.
  A native model switch recorded after the latest user record supersedes only that record's
  variant override. Keep its other overrides for the same turn. A prompt body's top-level
  `reasoningEffort`, which OmO's fallback retry sends, is stored as `options.reasoningEffort`
  unless the body sets that option itself.
- Use the same projection in [messages.ts](./messages.ts) for reads, sync replies, and event
  diffs. Keep message and part IDs stable across snapshots. Name a tool part and its arguments
  through `legacyName` and `legacyArguments`, since OmO matches history against legacy names.

## Drift

- Report drift only through [drift.ts](../drift.ts). It warns once per key, never throws, and
  never changes what the bridge does.
- History reads tolerate what this build doesn't know. Projection skips an unknown record type,
  assistant content kind, or tool status with `skippedVariant` from a `never`-typed default, so
  adding a union member still fails the typecheck, and every other part keeps its ID. Stored
  `omsago.client` or `omsago.markers` of the wrong shape reads as absent through
  `ignoredMetadata`. Both warn once per session and kind. Incoming prompts stay strict.
- `driftedContract` warns once per process and kind when OmO's contracts change: an unknown
  background task header (it still counts as a notice), a registry task that fails even the
  general `registryTask` shape (later attempts are normal), or an unreadable continuation
  marker (it still means no stop).

See [client.test.ts](../../tests/client.test.ts) for compatibility coverage of route contracts,
reload handoff, location scoping, and event recovery.
