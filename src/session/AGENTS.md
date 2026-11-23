# Session adapters

## Hook routing

- [`registerSessions`](./index.ts) owns `prompt`, `experimental.model.resolve`, `context`,
  `generate`, `title`, `compaction`, and `model.request`.
- `context`, `generate`, and `compaction` share the request path and apply `chat.params`;
  `title` runs the request transforms only. `model.request` adapts `chat.headers` separately.
- Only `context` consumes the pending primary turn. Keep `generate` and `compaction`
  from taking it, even though they share the same request path.
- Stage transformed system text locally. The message hook and history repair must finish
  before committing request messages and system; don't expose a half-transformed request
  when either transform fails.

## Prompt and model selection

- [`prompt.ts`](./prompt.ts) projects prompts into `chat.message` and accepts only text,
  file, and agent parts back. Other legacy part types raise `CompatibilityError`; don't
  silently drop them. Reuse original native file fields only when the part ID and file URI
  match, and original native agent fields only when the part ID and agent name match.
- `chat.message` sees the stored `omsago.client` variant or, if absent, the session model's
  variant. Don't save an unchanged inherited variant as a per-turn override.
- In [`index.ts`](./index.ts), `experimental.model.resolve` applies a stored primary-turn
  variant only if the resolved model offers it.
- [`model.ts`](./model.ts) projects the resolved request's variant into the legacy
  `chat.params` message. It validates the agent, target model, and any explicit variant in
  `resolveSwitch` before `applySwitch` changes session state. With no explicit variant,
  keep the current one only if the target model offers it.
- Strip OmO markers after the prompt hook, before the host stores the prompt. Keep them
  in `omsago.markers` metadata via [`markers.ts`](./markers.ts) so legacy readers can
  reconstruct the tagged text without exposing the markers in native history or to the model.

## Request history

- [`messages.ts`](./messages.ts) projects model-request history for the legacy hook, then
  restores native content. Pair tool calls and results within an assistant turn, not by
  call ID across the whole request.
- [`message-restore.ts`](./message-restore.ts) reuses unchanged native parts and rejects
  edits it can't represent. Edited reasoning drops the native signature and encrypted
  payload; those only cover the original text.
- `cleanInternalPrompts` removes markers, dedupes reminder blocks and already-returned
  child answers, and keeps a repeated notice if dropping it would leave the turn with
  nothing to answer. Across turns, only OmO's repeated reminders are deduped.
- See [`session-messages.test.ts`](../../tests/session-messages.test.ts) for history
  restoration, tool pairing and repair, transform failure, marker round-tripping, and
  notice deduplication with a repeat-only turn.
