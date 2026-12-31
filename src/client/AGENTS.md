# Legacy client bridge

This directory adapts OmO's legacy SDK calls and events to native OpenCode session APIs.

## Transport and reload

- Keep SDK construction and transport in [`createClientBridge`](./index.ts). The SDK's fetch
  routes requests in process. Keep `http://omsago.invalid` as its internal origin for older
  bridge versions that still require it during reload handoff.
- Keep `input.serverUrl` separate. Its loopback returns legacy 404s so OmO's own fetch client
  falls back to the plugin SDK. Don't serve SDK routes on that listener. With OmO's tmux
  integration on, OmO takes that URL for a server in its own process and would attach panes to
  it, so setup keeps OmO's pane manager off (see the [source guide](../AGENTS.md)); the listener
  and its lease stay as they are. One listener serves
  every bridge in the process and stops one handoff window after the last of them releases it.
  OmO keeps the address of the instance it set up last, whose directory may have no open bridge,
  so don't key the lease by directory. Older versions keep per-directory listeners under
  `loopbacks.v1`; leave that key to them.
- Keep route and observer handoff keyed by directory across reloads. `stop()` ends event
  delivery but leaves requests routable. After `close()`, old clients forward later requests to
  an open bridge for that directory or fail with 503 after the handoff window. The loopback lease
  can outlive the closed bridge during that window.
- A session read made during a session's work (a GET under `/session` other than `status`) does
  not wait for that window when its directory has no open bridge. The closed bridge's route sends
  it at once to an open bridge of another directory and replaces the client's own `directory`
  query with that bridge's, so `GET /session` answers for the calling session's location. It
  asks again on each pass of the wait whether the work still runs, so a read that outlives its
  work waits for a successor like any other call. OmO keeps the client of the instance it set up
  last, and the host unloads an idle location (`experimental.location_idle_timeout`), so without
  this every other location's session tools would stall for the window and then fail. `status`,
  every other route and calls from no session's work keep the window and the 503. A bridge of an
  older version answers `GET /session` for its own directory, so where versions mix OmO can list
  nothing instead of waiting for a reload.
- OmO keeps every legacy client it was given, so build the transport and anything else in
  `input` outside `createClientBridge`'s scope; after `close()` the transport reaches only the
  hand-off route. `stop()` and `close()` run every teardown step and rethrow the first failure.
  Clear session state only in `close()`.
- `close()` snapshots adopted children, background waits and notice admissions before clearing
  session state, and parks them as plain data for `successorMs`. Keep the `handoffs.v1` and `claimers.v1` keys and
  add only optional fields. The same directory's successor restores children still under the
  same parent, waits whose session has not reached a later idle, and admissions that haven't
  expired by their original admission time. A bridge without OmO's notices claims nothing.
  One that fails to start or stops before restore re-parks the original data, including unknown
  fields, for the time left. Leave unreadable entries for their parker's expiry. A started
  bridge can take an entry re-parked later if it was first handed on before that bridge started.
  During setup and take-over, old clients can still read waits and reuse admissions pending
  in the handoff. Validate them against the native session without taking ownership early.

## Requests and session status

- Add only operations the bridge can translate in [session-routes.ts](./session-routes.ts).
  Keep accepted fields explicit in the strict body schemas in [requests.ts](./requests.ts).
  Malformed bodies return 400; unsupported operations return 501.
- [discovery.ts](./discovery.ts) lists agents with the tuning the bridge was started with, as
  OpenCode v1 did: `temperature` and `topP` apart, every other setting in `options`.
- `GET /session/status` rejects when its listing fails, as the todo route does for an unknown
  list: OmO reads a resolved error body as no statuses.
- `listSessions` asks for 1000 sessions a page. OpenCode's own page holds 50 and orders them by last
  update, so a session that updates between two pages leaves the listing, and OmO's status poll takes
  a session it lacks for gone. Keep reading until a page is empty: a host may cap the limit.
- `GET /session` for this bridge's own directory answers for the location of the session whose
  OmO tool call is running, when that is another location. OmO keeps the legacy client of the
  instance it set up last for its session tools and filters the list for the calling instance's
  directory, so every other location would list nothing. A list for any other directory, or none,
  is as asked, and `GET /session/status` stays this bridge's own. Every location imports
  [toast-session.ts](./toast-session.ts) again, so its attribution lives on `globalThis`.
- Use `legacySession` for legacy session responses and events. It projects native permissions
  in order as `{ permission, pattern, action }`, using legacy names for the native actions.
- Start a child whose call names rules of its own with its parent's rules before them, as OpenCode's
  `subagent` does. OpenCode copies the parent's only when a call names none, and OmO's `task` always
  names one, so a rule the user set on the parent session never reached the child.
- Keep retry, held idle, and background waits distinct in [sessions.ts](./sessions.ts).
  Retry status applies only while native execution is busy. A child held for OmO's notice
  can report idle before the native turn ends; a session waiting on its own background
  work stays busy to OmO, unless it is a root parent awaiting OmO's notice: the status route
  applies `IdleHolds.status` last. Don't treat another session's work as a reason to keep
  it busy. OpenCode 2.7.0 holds the report of every child whose tree still runs background work and
  lists that child as its parent's own running subagent, so the parent waits as well: the report
  wakes it.
- `GET /session/:id` gives a busy session a `time.updated` no earlier than the end of the last gap of
  over a minute in OmO's status polls. OmO ends a background task that was silent for 45 minutes by
  the clock, which runs on while the computer sleeps, so a child at work when the lid closed was
  cancelled as it opened. OmO polls every 3 s while a task runs and reads the session after a poll, so
  the poll or that read sees the gap, whichever comes first, without a timer. A child that hangs while
  the computer is awake still ends.
- OpenCode 2.4.4 publishes `session.step.started` and writes the assistant record only once the
  provider streams its first content part. Until then a child's row has no model, which is
  expected: a fixture that needs a running step calls `ScriptResponse.begin()`, and no assertion
  is relaxed.
- OpenCode 2.4.4 also announces nothing when it sends a retried attempt, so `SessionRetries`
  expires a retry once its time has passed and the session reads busy again on the status route,
  the event stream and the subagent rows. The expiry is queued like a live event and applies only
  to a busy cached session on a synced stream: a gap decides nothing, since its resync recomputes
  the state, and `currentRetry` ignores a record whose retry has passed. `status()` never reads
  the clock. A live retry that arrives after its time is still reported first.
- An abort of a held child claims the hold instead of interrupting the native turn.
  Keep the waits for the claim and the parent's notice bounded.
- Under a busy parent, or one waiting on its own work, hold only a root parent's child that
  runs a background task OmO reported (`IdleHolds.runsTask`): a synchronous task's child ends
  inside its parent's turn, also when OmO continues a former background child synchronously,
  until OmO starts or continues a background task in it again; a `background_output` read
  carries no prompt and does not count. A notice that releases a held child is admitted with
  `resume: false`, so the child's report wakes the parent, or reaches its running turn, right
  behind it. OpenCode 2.6.4 offers `experimental.step` before the step promotes inbox input,
  but omsago does not register it. Messages added by that hook bypass the inbox and do not wake
  the session. The bridge admits the notice and report separately: a running turn that promotes
  the inbox between those admissions can take the notice one step before the report.
  When `IdleHolds.prompted` released nothing because the hold ended first, the prompt route
  wakes an idle parent with `interrupt({ resume: true })` unless a turn already took the notice
  in. OpenCode 2.6.5 rings a session's doorbell only for a prompt it admits, so a second prompt
  with the notice's admission id wakes nothing.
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
  precedence over snapshot recovery. Seed snapshots silently, reading busy sessions and waiting
  children, at most four at once; reconcile after stream gaps without repeating settled idles or
  announcing one while a restored wait still applies.
  Preserve lifecycle order and emit message diffs before settling events.
- A failed or slow seed doesn't fail startup. It retries from the queue, and until one succeeds a
  resync runs as a silent seed. One session's failed read or lookup retries that session alone,
  and a failed todo checkpoint removal is only logged; neither ends the resync or delivery.
- OpenCode writes a compaction summary in the background long before the compaction that may use it,
  through the same compaction hook, and announces nothing for it. OmO's compacting hook then counts
  the session as compacting and ignores its model errors, so its model fallback stays off. The
  bridge's own compaction hook runs after OmO's and queues `session.compaction.ended` for a request
  whose records show no running compaction (`runningCompaction`). Queue it before that read answers:
  a compaction the read misses then starts behind it, and OmO counts that one. Never send
  `session.compacted` for a background summary: OmO's other hooks act on it.
- `session.error` is the event that reports a failed turn. OmO's `runtime_fallback` acts on it and
  on a `message.updated` whose message has an error, and tells the two apart only while a retry it
  sent is in flight. OpenCode v1 delivered both at once. The bridge waits for each handler, so OmO
  would run the prompt on two fallback models, one after the other. A step's error may also be one
  OpenCode is about to retry. So `mutedError` names the error in the update of a failed message an
  abort, with no text, which none of OmO's fallbacks acts on. Don't leave the update out: OmO's todo
  continuation pauses only once it saw a reply. Don't send it later either: behind the error it
  clears Atlas's and the babysitter's abort marks, behind the idle it cancels the todo continuation.
  Don't send it without an error: OmO takes that for a parent's answer to a notice. A 402 whose text
  names a hard limit keeps its error, since OmO falls back for it from the update and declines it as
  a `session.error`.
- `session.error` also names the model the failed turn ran on (`turnModel`), which OpenCode v1 did
  not. OmO otherwise takes the one its config names. After a failure on a model the user picked it
  then runs that same model again, and its `model_fallback` continues on a model nobody configured.
  One case stays open: with `model_fallback` on, a retry OpenCode announces makes OmO stop the turn
  and guess the model from the `session.status` event, which has no field for it.
- `legacyError` marks a failure of the provider, the connection or the answer as retryable and
  leaves out a status below 400, since a stream that breaks still carries its 200. OmO falls back
  for an error it reads that way, or whose text it knows, such as an exhausted quota. By the time a
  turn fails, OpenCode has made its own retries. The type doesn't make a 400 or 422 retryable: OmO's
  todo continuation would send the refused request again. An error with a retry delay is retryable
  whatever its type or status. An error of the request, the account or a tool stays as OpenCode
  reports it.
- A compaction that uses a background summary runs no hook, so [todos.ts](./todos.ts) keeps two
  things: the list at the summary's anchor, from the compaction hook, and the list of each finished
  `todowrite`, from the tool's after hook, which ends before OpenCode records the call. Behind such a
  compaction the kept list answers only when the last `todowrite` in the boundary's `recent` text
  that did not fail carries the same list. That text only confirms a list and never supplies one: a
  user or a tool can put the same words in it. When neither fits, the todo route stays unavailable.
- A subagent watch never waits past `watchMs` and never rejects for a stop or an abort: it answers
  the unchanged or current snapshot. Until a seed succeeds it answers like `subagents`, and the
  seed's success changes the cursor of every watch held for it.
- The host never stores text, reasoning or tool-progress fragments, so a batch of only fragments
  reads nothing. Relay text and reasoning as `message.part.delta` only to the part the latest
  snapshot shows open under the fragment's own ordinal, and progress as the running tool part
  with its metadata replaced. A snapshot can be ahead of the stream; never fall back to the last
  open part. Keep that content out of the diff baselines, which hash durable parts only, and drop
  fragment tracking at a resync, a settle, a deletion, a move away, or a batch it can't read.
- Every snapshot reads a session's whole history, so [event-queue.ts](./event-queue.ts) lets events
  that only change messages wait for each other, for up to ten times what the last read took and at
  most 250 ms. Any other event ends the wait and shares their snapshot, so an idle, a status or a
  step start is never late and nothing overtakes it. `deliver` diffs the sessions whose message
  events went by before it handles the next event of any other kind: OmO takes a message update
  behind an idle status for new activity and drops the todo continuation it had begun. Only a prefix
  of fragments alone goes out ahead of the event that ended its wait. Add an event to `messageOnly`
  only if its case in `deliver` does nothing at once: `tool.success` also carries a todo list, which
  may wait.
- Refresh a session's subagent row before its error or idle goes out, live or from a catch-up, so a
  reader that reacts to a child's end no longer finds the child running.
- A session's first diff after the seed skips records settled before the seed ran. For a busy
  session whose seed read failed, that is its last idle, not `time.updated`.
- In [prompts.ts](./prompts.ts), return an empty 204 for async prompts after admission
  handling. Synchronous prompts wait and return a projected assistant message tied to the
  admitted user message, not a native admission record. A refused prompt stays a 400 or 404
  response with its error body here; only the client OmO is handed rejects it (see the
  [source guide](../AGENTS.md)).
- OmO's `runtime_fallback` aborts a failing turn and prompts its user message again under that
  message's id, the one prompt OmO sends with a `messageID`. OpenCode returns a message it holds and
  starts nothing, so `admissionID` drops an id the session's records show and the message runs again
  as a new one. A notice sent that way keeps its `messageID` for the notice check, or the notices
  the failed turn took in would only wake the session.
- A prompt's `tools` map replaces earlier session rules for the mapped native actions with
  resource `*`. Keep other actions and resources in order; don't replace the whole list. Keep a rule
  that asks too: toggles only allow or deny, so it is the user's, possibly inherited from the parent
  session, and `allowSessionScratch` has to see it on every prompt.
  Check the caller's signal between the native read and write. Per-turn tool filtering stays
  separate in [state.ts](./state.ts).
  OmO's `task` turns `write` and `edit` off for its read-only agents that way, and session rules
  follow the agent's, so the denial would take back the scratch files
  [scratch.ts](../domains/scratch.ts) allows. `allowSessionScratch` puts its rules last while the
  session holds the denial, unless a user's rule on the agent or the session is against edits.
  Run it on every prompt with `tools`, not only on one that repeats the denial: OmO continues a
  child without it, so a child from before the exception, or from before the user's rule, would
  keep its old rules. A session's own denial of every edit counts as OmO's, since they look alike.
- Keep prompt overrides in the user record's `omsago.client` metadata. In [state.ts](./state.ts),
  resolve and consume them per primary turn so a queued prompt can't change an earlier request.
  A native model switch recorded after the latest user record supersedes only that record's
  variant override. Keep its other overrides for the same turn. A prompt body's top-level
  `reasoningEffort`, which OmO's fallback retry sends, is stored as `options.reasoningEffort`
  unless the body sets that option itself.
- A legacy user message shows the `system` and `tools` its prompt stored, as sent, through
  `userInfo` in [message-entries.ts](./message-entries.ts), so single reads, pages, event diffs and
  the latest-user lookup of request hooks agree. Never infer them from the session's permissions
  as they stand now, and show no provider setting or other metadata. A field the prompt omitted
  is absent, an explicit `false` stays, and a stored value that doesn't parse shows nothing.
  Reading never applies overrides; only the turn's own request does. The variant is named
  apart in `messageEntry`, since a request resolves its own.
- An assistant message names its `agent` and `variant`, which the SDK's type omits. OmO continues a
  task under the agent that the child's newest message names. Without one it leaves out that agent's
  tool restrictions and allows `call_omo_agent`, which Explore and Oracle are denied.
- OmO lists a session's messages before and after every tool call. A list without a limit goes
  through `sharedReads`: one read per session at a time, and callers that come while it runs share
  the next, which starts after they asked. Never let a caller join a read already under way or keep
  a result, since the host offers nothing to check one against: `time.updated` does not move when a
  tool, a text or an inbox delivery is recorded.
- Use the same projection in [messages.ts](./messages.ts) for reads, sync replies, and event
  diffs. Keep message and part IDs stable across snapshots. Name a tool part and its arguments
  through `legacyName` and `legacyArguments`, since OmO matches history against legacy names.

## Drift

- Report drift only through [drift.ts](../drift.ts). It warns once per key, keeps one
  compatibility notice per kind (not per session), and never changes what the bridge does.
- History reads tolerate what this build doesn't know. Projection skips an unknown record type,
  assistant content kind, or tool status with `skippedVariant` from a `never`-typed default, so
  adding a union member still fails the typecheck, and every other part keeps its ID. Stored
  `omsago.client` or `omsago.markers` of the wrong shape reads as absent through
  `ignoredMetadata`. Both warn once per session and kind. Incoming prompts stay strict. The request
  path in [session adapters](../session/AGENTS.md) keeps an unknown shape as sent instead, and
  reports it with `keptVariant`.
- `driftedContract` warns once per process and kind when OmO's contracts change: an unknown
  background task header (it still counts as a notice), a registry task that fails even the
  general `registryTask` shape (later attempts are normal), an unreadable continuation marker (it
  still means no stop), or, when a launched task queues, a registry global that is missing, has no
  `activeTasks` map or holds a reader that is not a function (the tracker still does nothing). A
  task ID a valid registry lacks is normal: OmO archives fast tasks.
- Report OmO's text only behind a fixed anchor this build knows, so errors and user text stay
  quiet: task metadata with a `backgroundTaskId` no task shape accepts (`background_output`'s
  read of a task not yet started is a known shape that needs nothing), and a `call_omo_agent`
  result that opens with the launch sentence but doesn't parse. Both still do nothing.
- A Zod rejection the route answers with 400 reports `legacy request` with the operation, named
  from the method and fixed route names only, and each issue's path and code. Never put IDs,
  request values or Zod messages in it; the 400's status and body don't change.

See [client.test.ts](../../tests/client.test.ts) for compatibility coverage of route contracts,
reload handoff, location scoping, and event recovery.
