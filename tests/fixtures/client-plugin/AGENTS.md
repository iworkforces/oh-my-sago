# Legacy client fixture probes

This guide covers probe ownership and wiring. The [parent fixture guide](../AGENTS.md)
covers shared CLI startup and cleanup.

## Probe ownership

- [contracts.ts](contracts.ts): legacy discovery and session response contracts, including
  missing-session errors, pagination, cursor cycles, and invalid release dates.
- [history.ts](history.ts): selective history reads, request context, and synchronous reply
  conversion. Getters record which payloads the bridge reads.
- [turns.ts](turns.ts): turn results and errors, cancellation and prompt abort, compaction,
  live retry events, legacy prompt variants and model overrides, background notices, and idle holds.
- [stability.ts](stability.ts): event stream failure and recovery, location isolation,
  stop behavior, session deletion and lifecycle, and the todo failure path.
- [retry-recovery.ts](retry-recovery.ts): retry state on startup and after event stream gaps,
  including legacy status and the subagent list and watch RPCs.
- [subagents.ts](subagents.ts): which active descendants count for `omsago.subagents`
  during turns, retries, and background work, and when they drop out. Also how its watch answers
  before and after a seed, at its bound, and when the caller aborts or the bridge stops.
- [todos.ts](todos.ts): legacy todo reads and update events, child isolation, compaction,
  and restored reads after restart.
- [variants.ts](variants.ts): native model variant selection before a prompt and during a held
  tool turn. Checks provider requests without reporting metadata.

## Probe support

- [events.ts](events.ts): `EventLog` captures legacy events and lets probes wait from a
  recorded mark; use the session-specific idle and compaction matchers.
- [model.ts](model.ts): scripted responses, abort and hold controls, retry timing,
  captured variant and override requests, and the todo inputs.
- [system.ts](system.ts): native hooks around the legacy system transform check that
  metadata and cache hints stay with the original parts.
- [toasts.ts](toasts.ts): distinguishes a session hook's scoped toast from the unscoped
  toast emitted by work that runs after the hook settles.

## Command wiring and JSON expectations

- [index.ts](index.ts) composes the bridge, scripted model, and hooks. Its
  `fixture-client-contracts` command runs history through `verifyClient`, calls retry recovery
  directly and reports `retryRecovery`, and awaits the assertion-only live variant probe before
  writing `omsago.fixture` metadata. The `variants` field still comes from `verifyTurns`.
- The [main client scenario](../client-scenario.ts) checks toast delivery and reads the
  combined metadata. In the [todo restart scenario](../client-todo-scenario.ts),
  `fixture-client-todos` reports the todo session ID and checks the failure path;
  `fixture-client-todo-read` uses that ID to verify the list after restart.
- The [focused client test](../../client.test.ts) compares each scenario's exact JSON. Leave
  expected JSON unchanged when only assertions change, including additions to the live variant
  probe. Update the matching expectation only when the reported metadata changes. Don't loosen
  equality to make a regression pass.
