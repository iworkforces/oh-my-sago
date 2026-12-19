# Legacy client fixture probes

This guide covers probe ownership and wiring. The [parent fixture guide](../AGENTS.md)
covers shared CLI startup and cleanup.

## Probe ownership

- [contracts.ts](contracts.ts): legacy discovery and session response contracts, including
  permission reads/events and prompt tool toggles, missing-session errors, pagination, cursor
  cycles, and invalid release dates.
- [history.ts](history.ts): selective history reads, request context (including a model the
  enabled list omits), and synchronous reply conversion. Getters record which payloads the bridge
  reads. Its `storedTurns` from [history-records.ts](history-records.ts) are adjacent prompts with
  contrasting stored overrides, one of them malformed: every read path must show each prompt's
  `system` and `tools` and nothing else.
- [turns.ts](turns.ts): turn results and errors, cancellation and prompt abort, compaction,
  live retry events, legacy prompt variants and model overrides, the `system` and `tools` a prompt
  stored read back through a recreated bridge, background notices, and idle holds.
  Also `call_omo_agent` results, twin children, links, background waits and notice admissions
  handed on at reload, retrying notices, OmO contract drift warnings, which include a registry the tracker can't read
  (a task ID an empty registry lacks is quiet), and malformed metadata. Its `verifyDispatch` sends
  refused and accepted prompts through the ordinary SDK and through `omoClient` on one session: the
  refusals must reject with the response's status and body, and each success stores one turn.
- [stability.ts](stability.ts): event stream failure and recovery, location isolation,
  stop behavior and mixed-version handoffs, session deletion and lifecycle, and the todo failure path.
- [retry-recovery.ts](retry-recovery.ts): retry state on startup and after event stream gaps,
  including legacy status and the subagent list and watch RPCs.
- [subagents.ts](subagents.ts): which active descendants count for `omsago.subagents`
  during turns, retries, and background work, and when they drop out. Also how its watch answers
  before and after a seed, at its bound, and when the caller aborts or the bridge stops.
- [todos.ts](todos.ts): legacy todo reads and update events, child isolation, compaction,
  and restored reads after restart.
- [variants.ts](variants.ts): native model variant selection before a prompt and during a held
  tool turn. Checks provider requests without reporting metadata. Its agent tuning probe reports
  the provider-side settings of an agent's turns, with and without a variant, under prompt
  overrides, and for an admitted fallback-shaped prompt body. It also reports the agent a session
  without one shows `chat.message`, and how a started bridge lists the tuned agent. Its history
  probe asserts without reporting: in sessions that name no model, after a reply on another, the
  model and variant `chat.message` gets (recorded by `observeChatMessage` before the fixture hook
  edits anything), the reply's record and the provider's variant header must agree. A variant an
  agent configures is the exception: the next turn's hook inherits it from the reply, nothing is
  saved, and the request drops it. A prompt's override is never inherited, and a new one wins.

## Probe support

- [events.ts](events.ts): `EventLog` captures legacy events and lets probes wait from a
  recorded mark; use the session-specific idle and compaction matchers. `StepWatch` reports the
  host's native text starts, which `model.hold()` waits for.
- [model.ts](model.ts): scripted responses, abort and hold controls, retry timing,
  captured variant and override requests, and the todo inputs. `hold()` begins the held response
  and settles `entered` only after the host publishes that session's `session.text.started`,
  because OpenCode 2.4.4 starts a step only on the first content part. If none arrives within
  10 s, `entered` rejects with "Timed out waiting for the host to start the held step of
  <session>"; fix the hold, never the expected JSON.
- [system.ts](system.ts): native hooks around the legacy system transform check that
  metadata and cache hints stay with the original parts.
- [warnings.ts](warnings.ts): records OmO contract drift warnings from setup on and checks that
  the notices RPC retains each one, folding repeated drift from different sessions. It also probes
  the retained-notice store over the `omsago` RPC: the kind and fixed title of every notice, a
  withdrawal that waits for the last location's claim and emits one `withdrawn` event, a notice
  raised again after it, `status` against `notices` with the strict schema and no workspace or
  home path, and `inspect` against `status`: the same body, phase `started` and no workspace or
  home path. It watches the `toast` and `withdrawn` events through an emitter it publishes, runs
  before the retained warnings check and leaves the store as it found it. `verifyHookSet` checks
  the hook baseline: a set without `chat.headers` reports drift once, and the whole baseline, with
  or without `shell.env`, or no hooks at all, reports none. It runs right after the turns probe,
  because the host loads this plugin a second time later and that copy's recorder takes the
  warnings. The packed plugin's
  `status` and `inspect` are read in the [packaged scenario](../packaged-plugin-scenario.ts), the
  latter as started before and after the reload.
- [toasts.ts](toasts.ts): distinguishes a session hook's scoped toast from the unscoped
  toast emitted by work that runs after the hook settles.

## Command wiring and JSON expectations

- [index.ts](index.ts) composes the bridge, scripted model, and hooks. Its
  `fixture-client-contracts` command runs history through `verifyClient`, calls retry recovery
  directly and reports `retryRecovery`, and awaits the assertion-only live variant and dispatch
  probes before writing `omsago.fixture` metadata. The `variants` field still comes from
  `verifyTurns`.
- The [main client scenario](../client-scenario.ts) checks toast delivery and reads the
  combined metadata. In the [todo restart scenario](../client-todo-scenario.ts),
  `fixture-client-todos` reports the todo session ID and checks the failure path;
  `fixture-client-todo-read` uses that ID to verify the list after restart. `fixture-client-fork`
  starts the legacy feed just for a real fork, then checks its creation before the first prompt
  and stops the feed before the unobserved compaction.
- The [focused client test](../../client.test.ts) compares each scenario's exact JSON. Leave
  expected JSON unchanged when only assertions change, including additions to the live variant
  and dispatch probes. Update the matching expectation only when the reported metadata changes.
  Don't loosen equality to make a regression pass.
