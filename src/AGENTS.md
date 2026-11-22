# Source entry points

Server and TUI composition, user discovery, and the shared RPC contracts.

## Server lifecycle

- In [index.ts](./index.ts), register toast RPC before creating the bridge so the bridge
  has a toast emitter. Register user discovery before initializing OmO.
- Once OmO returns hooks, register subagent RPC, then fetch legacy config. Merge discovered
  commands first so config commands win on name collisions; register domains before sessions.
- Read OmO config only after OmO has had a chance to migrate older config files. Start the bridge
  last, after registration, with the background notification flag and task TTL from that config.
- Defer each disposer as setup succeeds so a later failure unwinds earlier registrations.
  Move the async disposal stack to the host only after startup succeeds.
- Preserve reverse disposal: sessions, domains, subagent RPC, event delivery, OmO (if it exposes
  a disposer), discovery, bridge request routing, then toast RPC. OmO needs that routing while
  it aborts child sessions during shutdown.
- Start in [user-discovery.ts](./user-discovery.ts) for home-directory command and skill discovery.
  It checks `~/.agents` and `~/.opencode`, skipping commands and skills the host already knows.

## TUI lifecycle

- In [tui.ts](./tui.ts), gate session creation, execution success, and session-scoped RPC toasts
  on the current route being a session with the same root as the event's session.
  Compare roots, not the exact session IDs. Unscoped RPC toasts bypass that check.
- Append [subagent-sidebar.ts](./subagent-sidebar.ts) to `sidebar.content` and pass the slot
  input through. Its session ID scopes the list request; it doesn't use the toast's family filter.
- Keep the slot and subscriptions on the same disposable stack so a failed registration
  unwinds earlier listeners and normal teardown removes both the slot and listeners.

## RPC and shared types

- [toast.ts](./toast.ts) owns the legacy toast body, the RPC event payload, and the emitter type.
  `omsago` is event-only; only the RPC payload carries an optional `sessionID`.
- [subagents.ts](./subagents.ts) owns `omsago.subagents.list` and the row and status types.
  The server delegates to the bridge; the sidebar sends `{ sessionID }` and reads active rows.
- Use [enums.ts](./enums.ts) for shared native and legacy string literals, including the toast
  variants used by the schema. Change the shared RPC definitions rather than duplicating payloads
  in either entry point.
