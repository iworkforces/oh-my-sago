# Legacy client fixture probes

This guide covers probe ownership and wiring. The [parent fixture guide](../AGENTS.md)
covers shared CLI startup and cleanup.

## Probe ownership

- [contracts.ts](contracts.ts): legacy discovery and session response contracts, including
  missing-session errors, pagination, cursor cycles, and invalid release dates.
- [turns.ts](turns.ts): turn results and errors, cancellation and prompt abort, compaction,
  retries and model overrides, background notices, and held-idle transitions.
- [stability.ts](stability.ts): event stream failure and recovery, location isolation,
  stop behavior, session deletion and lifecycle, and the todo failure path.
- [subagents.ts](subagents.ts): which active descendants count for `omsago.subagents`
  during turns, retries, and background work, and when they drop out.
- [todos.ts](todos.ts): legacy todo reads and update events, child isolation, compaction,
  and restored reads after restart.

## Probe support

- [events.ts](events.ts): `EventLog` captures legacy events and lets probes wait from a
  recorded mark; use the session-specific idle and compaction matchers.
- [model.ts](model.ts): scripted responses, abort and hold controls, retry timing,
  captured variant and override requests, and the todo inputs.
- [system.ts](system.ts): native hooks around the legacy system transform check that
  metadata and cache hints stay with the original parts.
- [toasts.ts](toasts.ts): distinguishes a session hook's scoped toast from the unscoped
  toast emitted by work that runs after the hook settles.

## Wire a probe through the right scenario

1. Add assertions in the owning probe. [index.ts](index.ts) composes the bridge,
   scripted model, and hooks, registers the commands, and reports `omsago.fixture`
   metadata on the command session.
2. Wire bridge probes to `fixture-client-contracts`. The [main client scenario](../client-scenario.ts)
   checks toast delivery and reads the combined metadata result.
3. Keep todo persistence in the [todo restart scenario](../client-todo-scenario.ts).
   `fixture-client-todos` returns the todo session ID; `fixture-client-todo-read` uses
   it to verify the list after restart.
4. The [focused client test](../../client.test.ts) compares each scenario's exact JSON.
   For a deliberate contract change, update the affected probe and its matching test
   expectation together. Don't loosen equality to make a regression pass.
