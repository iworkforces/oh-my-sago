# Session adapters

## Hook routing

- [`registerSessions`](./index.ts) owns `prompt`, `experimental.model.resolve`, `context`,
  `generate`, `title`, `compaction`, and `model.request`.
- `context`, `generate`, and `compaction` share the request path and apply `chat.params`;
  `title` runs the request transforms only. `model.request` adapts `chat.headers` separately.
- Only `context` consumes the pending primary turn. Keep `generate` and `compaction`
  from taking it, even though they share the same request path.
- A primary request reads the history once, in `experimental.model.resolve`. The host promotes the
  inbox before that hook and reads the history it sends right after it, so the latest user record
  found there is the one the request answers. The turn carries its message to `chat.params`, and
  `context` hands a copy of that input to the same request's `model.request` for `chat.headers`.
  The input is taken once and dropped when the next request resolves; a request of another kind, or
  one the host sends again without preparing it, reads for itself.
- `context` also corrects OmO's pinned todowrite description on that request only. While OmO's
  `todo-description-override` hook is enabled, a passage the description no longer contains
  reports drift once.
- The request transforms limit OmO's tool inventory to the tools the request offers, in
  [`omo-tool-prompt.ts`](./omo-tool-prompt.ts). An inventory heading in OmO's model-core frame
  followed by groups the section patterns don't consume reports drift once and stays as OmO wrote
  it. A group heading that still stands in the section after the groups the patterns did consume,
  before the section's next heading, reports drift once as its own contract and also stays. OmO's
  `(none)`, text outside the frame, such as a title request, and headings in other sections of
  the frame, such as its rules and tests, are not drift. Its file-operations paragraphs follow the
  offered edit, `read` and `grep` tools, and the heading goes with the last one, before whatever
  heading or tag comes next.
- Stage transformed system text locally. The message hook and history repair must finish
  before committing request messages and system; don't expose a half-transformed request
  when either transform fails.

## Prompt and model selection

- [`prompt.ts`](./prompt.ts) projects prompts into `chat.message` and accepts only text,
  file, and agent parts back. Other legacy part types raise `CompatibilityError`; don't
  silently drop them. Reuse original native file fields only when the part ID and file URI
  match, and original native agent fields only when the part ID and agent name match.
- `chat.message` sees the model the host will use: the session model, then the model of the
  session's agent, or of the default agent the host lists first when the session has none, if
  that model is available, then the model of the session's latest assistant reply if that is
  available, then the location default. It sees the stored `omsago.client` variant or, if
  absent, the variant that selection carries: the session's, the agent's, or the reply's unless
  that was only its prompt's override. Without a session agent it names that default agent.
  Don't save an unchanged inherited agent, model, or variant as a per-turn override or a session
  switch.
- OmO's fallback compares each prompt with the model it last named, variant included, and takes a
  difference for a switch by the user: it forgets which models failed and starts its list over, on
  the model that just failed. A legacy prompt often names a model and no variant, though the session
  keeps its own where that model offers it. So `ClientSessionState.named` remembers that model and
  the variant the session has on it, and `chat.message` shows no variant while the session still
  runs that pair. This holds for later prompts and for a session created without a model too. Some
  of OmO's other hooks set a variant when they see none, such as think mode, so the bridge drops one
  set for such a prompt unless the hook changed the model too. The record lives as long as OmO's own
  state, in memory. A prompt that names a variant is shown with it. Where that isn't the session's
  own, or the user changes the variant after a fallback, OmO runs a model that fails in a later turn
  once more before it goes on. OmO sets its `ultrawork.variant` even over a variant it sees, and
  this drop would take that too. It costs nothing while OmO calls `client.provider.list` unbound,
  which keeps that setting from ever applying. Revisit the drop when that call works.
- `hostModel` in [`prompt.ts`](./prompt.ts) reads the history only when neither the session nor
  its agent names an available model. It takes the latest assistant record in native order,
  whatever its state, as the host does, and never looks further back: when that reply's model is
  no longer available the turn runs on the default, not an older reply's model. The reply's
  variant is inherited as the host carries it, unless it equals the override `storedOverrides`
  reads from the last user record before the reply: that was only its turn's, so it reaches no
  later turn, and a hook that sets a variant only when none is present, like OmO's think mode,
  still sets one. A prompt's own override wins over an inherited variant. The history starts at
  the latest completed compaction, so a session whose latest reply came before one reads as
  having none until a new reply lands, and `chat.message` shows the default where the host still
  runs the earlier reply's model; a reply whose user record a compaction cut off shows its
  variant, since no override can be read. This inheritance is prompt-time only. Saving is a
  separate step: only an agent or model the hook itself changes is saved, by `resolveSwitch` and
  `applySwitch`. Unchanged, the inherited variant is saved as neither an override nor a switch,
  and `experimental.model.resolve` still drops a carried variant nothing selects, so the request
  runs without it and the next prompt reads the new latest reply.
- In [`index.ts`](./index.ts), `experimental.model.resolve` applies a stored primary-turn
  variant only if the resolved model offers it. With no stored variant, it drops one the host
  carried over from an earlier request unless the session's model or the agent's model selects it
  (`selectsVariant`), so a turn's override never reaches later native prompts.
- [`model.ts`](./model.ts) projects the resolved request's variant into the legacy
  `chat.params` message. It validates the agent, target model, and any explicit variant in
  `resolveSwitch` before `applySwitch` changes session state. With no explicit variant,
  keep the current one only if the target model offers it. For an initial OmO child prompt with
  no selected effort, use the agent's matching model variant, or `xhigh` if none is configured,
  only when the target model offers that variant. `requestContext` builds the legacy input from
  the request's agent and resolved model. A request model the plugin's enabled-only list omits,
  as after a `model.resolve` redirect, still reaches OmO's system, params and headers hooks:
  `requestModel` builds its entry from the provider, model and variant the request carries, and
  answers 404 only when the provider isn't listed. `resolveSwitch` and the other explicit switches
  keep rejecting a model that isn't listed.
- `seedAgentOptions` merges the request agent's tuning from
  [agents.ts](../domains/agents.ts) into `event.options` before `ClientSessionState.apply` adds
  the turn's prompt overrides, so those always win. A key the selected variant defines keeps the
  variant's value, `maxTokens` stays within the request's output limit (the host's, else a
  positive model limit), and `textVerbosity` yields to one the model defines. Never pin the
  agent's model with `switchModel`.
- `dropRefusedOptions` in [`refused-options.ts`](./refused-options.ts) ends `context`, `generate`
  and `compaction`, after `chat.params`. OmO writes an agent's options for the model it configures,
  and a category, a fallback or the user then runs the agent on another one. OpenCode v1's provider
  packages left out what their API refuses. OpenCode 2 sends every option, and a refused one fails
  the request. Five rules apply:
  - An API refuses an option it has no parameter for, and the host sends such an option under its own
    name: `thinking` on OpenAI's, `reasoningEffort` and `textVerbosity` on Anthropic's, all three on
    Gemini's, and `thinking` and `textVerbosity` on Mistral's, Groq's and Cerebras'. Bedrock's own
    API serves every maker's models and hands the option to the model. Most refuse it, Kimi ignores
    it, and only Claude knows `thinking` there. So a model that nothing names, such as an inference
    profile that is only an ARN in the config, goes without `thinking`. It keeps its sampling options,
    even beside a `thinking` that its own variant sets. The table names exact host packages. Any other
    package keeps every option, since its server may take it or, like xAI's, ignore it. Add one only
    when its API is known to refuse what it has no parameter for.
  - The API behind a ChatGPT sign-in refuses `temperature`, `topP` and `topK` on every request, and
    gets no `maxTokens`, which the host itself leaves out for it. The host reaches it through
    OpenAI's package, so only the address tells the two apart.
  - A model refuses sampling options wherever it is served. GPT, Claude and Kimi take none when the
    catalog says that the model takes no temperature, and the host then leaves out the temperature
    alone. Otherwise GPT takes them at effort `none` alone; when nothing sets an effort, the host or
    the API reasons at medium. The open-weight `gpt-oss` and the models before GPT-5 take them at
    any effort. Claude takes no `topP` beside a temperature, and while it thinks only a `topP` of
    0.95 or more. An effort counts as thinking for Claude, since that is how an OpenAI-compatible
    server is told to turn it on. Whether a model reasons is read from the request's options, then
    the variant, then the model, at any depth, since Bedrock's package keeps it in the body. See
    [OpenAI's rule](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.1),
    [Kimi's](https://platform.kimi.ai/docs/api/models-overview) and
    [Anthropic's](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration#sampling-parameters).
    The host speaks Anthropic's API version `2023-06-01`. Version `2026-10-21` takes no sampling
    option at all, so check which one a new host speaks when you qualify it.
  - Claude 4.7 and later, the ones that take no temperature, think adaptively and refuse a budget of
    tokens (`thinking` of type `enabled`). OmO gives its agents one unless they are configured for
    GPT or for a later Opus, Fable or Mythos model. Without it the host sets up thinking as for its
    own agents. An older Claude refuses a budget beside another type of `thinking`, and Bedrock's
    package merges the agent's into what a variant has in the request body.
  - GPT and Grok refuse values too. On the packages in the table's first row and on xAI's, an agent's
    effort steps down to the closest one that the catalog offers for the model, and goes when there is
    none. `gpt-5.1` takes no `xhigh` and Grok 4.20 no effort at all, while OmO only knows what all
    models of a generation take together. Other packages keep the effort, since their catalog entries
    leave out efforts that a model has. So do other makers' models, such as DeepSeek on Azure, and a
    model that only a config names: the host lists the same efforts for each of them. `textVerbosity`
    goes for a GPT that takes `medium` alone, which is one before GPT-5, GPT-5's chat model and Codex
    before 5.3. The host itself asks Codex 5.1 and 5.2 for `low`.
- A model that only a config names, such as Claude behind a proxy, has no family in the host's list,
  and the `temperature: false` of a v1 config doesn't reach that list. `identify` reads both from
  the maker's name for the model: `claude-` or `gpt-` at the start, after a `/`, `.` or `:`, or behind
  `anthropic-` or `openai-`, and Claude's version, also without a point (`claude-opus-46`).
  `makersName` looks for it in the id that goes to the API, then in the config's key and in the name
  on screen, and takes the first that says which model it is. The id alone isn't enough: an Azure
  deployment, a proxy's alias or the ARN of an inference profile says nothing about the model, and
  OpenCode's docs ([Azure](https://opencode.ai/docs/providers/#deployments),
  [Bedrock](https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/v1/content/providers.mdx))
  name the model in the key. A key or a name on screen without a version (`claude-opus`, or
  `claude-opus-1m` with its context size) doesn't count. Otherwise a Claude behind an ARN would get
  OmO's budget, and it may be one that refuses it.
  With any other name in front (`databricks-claude-opus-4-8`) it stays unknown, since other makers
  name a model after the Claude it was trained on. A Claude whose id has no version
  (`claude-opus-latest`) counts as one that takes a temperature. Don't read Kimi's version from its
  id: providers disagree about the same version.
- Strip OmO markers after the prompt hook, before the host stores the prompt. Keep them
  in `omsago.markers` metadata via [`markers.ts`](./markers.ts) so legacy readers can
  reconstruct the tagged text without exposing the markers in native history or to the model.
  A stored value that isn't a string list reads as no markers and warns once per session.

## Request history

- [`messages.ts`](./messages.ts) projects model-request history for the legacy hook, then
  restores native content. Pair tool calls and results within an assistant turn, not by
  call ID across the whole request.
- [`message-restore.ts`](./message-restore.ts) reuses unchanged native parts and rejects
  edits it can't represent. Edited reasoning drops the native signature and encrypted
  payload; those only cover the original text.
- A message role, content kind, tool result kind or media source the pinned types lack never fails
  the request. Each switch ends in a `never`-typed default that reports through `keptVariant` in
  [drift.ts](../drift.ts), once per kind and type string, so a new member of a pinned union still
  fails the typecheck. The part reaches OmO's hooks as a `snapshot` part, like compaction and
  effort parts, and returns as the native part: an edit to it is rejected like any edit that can't
  be represented, while edits to the known parts of its message apply. A tool result of an unknown
  kind hides its call the same way. A message of an unknown role keeps its id, metadata and
  content, shows OmO opaque parts only, and takes no part in tool pairing. It also keeps its exact
  position, unlike a user or system message, which still follows its turn's tool results.
  `answerTurn` returns it apart, with the message before it in its turn, and `restoreTurns` puts
  it directly after the output message standing for that message: the assistant's message as
  rebuilt, what a tool message's first result batch became, a user or system message itself, or a
  previous message of an unknown role. One that led its turn goes first. One that followed a tool
  message left without results goes after the turn's last repaired message.
- `cleanInternalPrompts` removes markers, dedupes reminder blocks and already-returned
  child answers, and keeps a repeated notice if dropping it would leave the turn with
  nothing to answer. Across turns, only OmO's repeated reminders are deduped.
- See [`session-messages.test.ts`](../../tests/session-messages.test.ts) for history
  restoration, tool pairing and repair, transform failure, marker round-tripping, and
  notice deduplication with a repeat-only turn.
