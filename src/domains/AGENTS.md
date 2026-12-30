# Domain adapters

Follow the [root guide](../../AGENTS.md). This directory adapts legacy OmO config and hooks
to native OpenCode v2 registrations.

## Registration and native outcomes

- [Server setup](../index.ts) calls [`registerDomains`](index.ts) and owns its disposer.
  Run `hooks.config` before deriving registrations. Keep transforms and hooks in the
  async disposal scope so partial setup unwinds and teardown unregisters them.
- In [index.ts](index.ts), `shell.env` and `permission.ask` refine native results.
  Accept only string-valued environment maps and recognized permission effects.
  If the hook throws or produces invalid output, warn and keep the native result.

## Config adapters

- [agents.ts](agents.ts) applies overrides and defaults. Remove agents with disabled or invalid
  definitions rather than leaving a less restricted native agent. Keep the native default for
  invalid choices. Prefer `steps` over `maxSteps` when both are set. Keep a valid agent's
  `thinking`, `reasoningEffort`, `maxTokens`, `textVerbosity`, `temperature`, `top_p`, and
  `options` as its tuning, which `registerDomains` returns for the session hooks. Never write
  them to `agent.request`, which the host doesn't read.
  When registering a valid legacy agent definition, place the global rules with `placeGlobal`
  in [permissions.ts](permissions.ts), and add the agent's own tool toggles and explicit
  permissions last. The global rules keep their order: tool denials, then permissions. A global
  rule that doesn't deny goes before the agent's first native rule for the same action, so a
  native ask or denial wins, and follows the native rules when the agent has none. Global denials
  follow every native rule, so they still narrow access. Don't apply the global rules separately
  to untouched native agents. Deny invalid global rules at the affected action and resource
  instead of skipping them.
  A legacy definition with its own prompt replaces a native agent of the same name. If a `*`
  denial among the native rules confines that agent, as for OmO's explore, insert allows for
  `skill`, `skill_mcp`, `execute`, and each MCP server's `<server>_*` right after the denial,
  never after a global `*` denial. Skip any that a later rule in the placed list allows a
  selection of, so OmO's LSP selection stands. `watchMcpServers` in
  [mcp.ts](mcp.ts) leaves out a server whose prefix another tool's name shares, or whose
  namespace holds a tool whose input is not plain JSON Schema, and reloads agents when the
  prefixes change, since host servers can appear after setup. OpenCode registers a server's
  tools from a saved listing before the server connects and keeps them after its connection
  drops, so connection state says nothing about who owns a tool. A plugin tool with plain JSON
  Schema input in a namespace named like a configured server is therefore taken for that server's.
- [permissions.ts](permissions.ts) maps legacy actions and rule shapes to native ones, and
  `legacyAction` maps native actions back for `permission.ask`. It also owns `placeGlobal`, and
  `matches`, which follows OpenCode's own rule patterns. Keep invalid agent-level rules as errors so
  `agents.ts` can remove the invalid agent.
- [scratch.ts](scratch.ts) lets the agents OmO keeps from editing, Explore, Oracle, Metis and Momus
  under every ID `roleIDs` finds, write scratch files. OmO denies them every edit, OpenCode checks
  a write through Code Mode's `file(path)` as an edit too, and its instructions tell every agent to
  keep temporary files in its own temp directory. `scratchRules` allows that directory and those
  `mktemp` makes (`tmp.*`), which OmO's prompts ask for. Leave out the rest of the system's temp
  directory, where projects and worktrees also live. OpenCode checks a file by the path it was given,
  so each place has a rule for the real temp directory and one for its `TMPDIR` spelling where they
  differ, as on macOS. It checks a file of the session's project by its relative path, so a project kept in the
  temp directory stays protected. The rules end in `?*`, which nobody writes by habit: omsago has to
  tell them from a user's own rules for the same place, on the agent and on the session.
  Rules can't tell where a path leads, so on the permission hook `registerScratch` decides an edit by
  the rules without the exception when `reachesOutside` in [scratch-files.ts](scratch-files.ts)
  follows it through a symlink out of scratch, or into a git worktree whose repository is kept
  elsewhere: OmO's denial refuses it, and a user's rule may ask or allow. A clone kept in scratch is
  scratch. The exception is for files, never for a directory: OpenCode checks `worktree_remove` as
  an edit of one and deletes whatever is in there, a project's own worktrees included.
  Judge only an edit the exception itself allows. An approval the user saved shows in the event's
  effect and in no rule, so judging others would ask again about what they allowed for good.
  A user's rule against edits wins. `agents.ts` puts the exception right after such an agent's own
  rules, so native rules follow it, and `allowAgentScratch` leaves it out where `omo.json` asks
  about edits or denies some. A denial of every edit there looks like OmO's own once OmO has merged
  the two, so `readOmoConfig` reports the agents it names and `readOnlyAgents` leaves them out. As
  in OmO since 5.1.203, a project's file adds denials and lifts none of the user's own.
  Under the exception OpenCode would offer the edit tools again, so `registerScratch` hides them
  from each request and names the directory in the `execute` description. It decides from the
  agent's rules and then the session's, never from the prompt: a later prompt may carry no `tools`,
  and a user's rule can let the same agent edit anywhere.
- [commands.ts](commands.ts) validates agent and model switches via [model.ts](../session/model.ts)
  before changing the session. Match native text-only expansion and outer trimming before the hook
  via [command-expansion.ts](command-expansion.ts).
  Reject subtasks, shell or file expansion, and non-text parts returned by the hook. A subtask is
  `subtask: true` or an agent in `subagent` mode with `subtask` unset; an explicit `false` runs
  inline, and an absent agent implies nothing. The literal `@{upstream}` that OmO's `git` command
  uses expands nothing, so the template check removes that exact text first.
  Register no command whose name `command.list` already shows, the host's own or an earlier
  plugin's, so a legacy definition cannot replace a native handler or its description. Read the
  list on every setup and keep no names in module state. The pinned host registers project files
  after plugins, so they already win a name.
  Give each dispatch its own `messageID` in the hook input: OmO answers each identity once, and
  without one it keys on command and arguments for 100 ms, which drops an intentional repeat.
  [command-parts.ts](command-parts.ts) drops the unedited expansion only when the hook added a part
  with OmO's `<auto-slash-command>` tags, and keeps every other part.
  Apply switches only after the hook output is accepted. Rebase prompt mentions via
  [prompt.ts](prompt.ts) only within the surviving range of one raw `$ARGUMENTS` expansion or
  implicit append, and only if that range survives the hook unchanged at the same offset.
  A part with `synthetic`, `metadata` or `time` also sends the part layout as prompt text
  metadata, so the session hook shows OmO's goal marker to `chat.message` as its own synthetic
  part and the turn keeps no marker once OmO consumes it. An annotation that is not JSON refuses
  the command before the switch.
- [mcp.ts](mcp.ts) keeps native configured definitions over competing legacy definitions.
  Toggle-only entries update existing servers. Honor `enabled: false` for an existing
  server even if the rest of the legacy entry is malformed. Map a legacy server definition's
  `timeout` to startup, catalog, and execution timeouts.
- [planning.ts](planning.ts) gives OmO's Sisyphus the planning workflow: consult Metis, interview
  the user, write the plan to `.omo/plans/`, and have Momus review that path. `registerAgents`
  passes it the Metis and Momus IDs that are callable after the agent transform, since OmO may
  rename them. A Sisyphus request that offers `task` gets the workflow as one more system part,
  or a note to report the limitation when either agent is unavailable. No other agent gets it.
  The model runs the steps, so a test checks that the IDs reach the request, never the wording.
- [tdd.ts](tdd.ts) gives OmO's Sisyphus and Sisyphus-Junior the test-first policy as one more
  system part of each request, under every ID `roleIDs` in [planning.ts](planning.ts) finds for
  them, since OmO may rename them. [Server setup](../index.ts) registers it right after the domains
  and only while `readOmoConfig` reports `tdd` on, which follows OmO: the last `sisyphus_agent`
  section OmO keeps decides, and no section means on. No other agent gets it. The planning scenario
  checks that the exported `tddPolicy` reaches the request, never its wording.
- [delegation.ts](delegation.ts) keeps OmO's Sisyphus to the children OmO supports: a category,
  which runs Sisyphus-Junior, or an agent OmO names. OpenCode's `general` is refused on each path
  that starts a child or changes its agent. The before-hook judges `subagent` and OmO's `task` by
  their input, where a follow-up to a child shows. The permission hook judges the paths that only
  ask for the `subagent` action: Code Mode's `agent()` and `agent.start()`, which run `general`
  unless told otherwise, and automations. It is registered after the `permission.ask` adapter so
  its refusal stands. Both refuse Sisyphus-Junior without a category, but let `subagent` continue
  a child under it. A `task` with a category, which may itself be named `general`, or with a child
  session's `task_id` passes whatever its `subagent_type`; OmO takes any other `task_id` as a new
  start. `taskAgent` reads a `subagent_type` as OmO's `matchesRequestedAgent` does, and OmO's own
  refusal of a direct Junior misses a `displayName`. A Sisyphus request also loses
  `general` from the `subagent` tool's list and gets one more system part that corrects
  OpenCode's Code Mode guide. Other agents keep OpenCode's delegation. The planning scenario
  checks which children start, never the wording.

## Tools and values

- [tools.ts](tools.ts) prepares schemas and adapts tool hooks. Register each legacy tool with
  `options.permission` set to its native action, so OmO's `task` denials hide its `task` tool.
  Run `tool.definition` on omsago's own tools at registration, and on native tools per request
  for the tools that request offers, under their native IDs, not legacy aliases: OmO writes each
  definition it has seen into the prompt of that request and every later one as a tool to call,
  and OpenCode offers `patch` or `edit` and `write` by model. Reshape only the request's copy;
  updating a registered native tool rewraps its execute. Don't replace a completed result when the
  legacy after-hook fails. Give each legacy `execute` the native call ID as `callID`, the `event.id` its before and after hooks see: OmO keys the metadata a tool publishes by session and call, and recovers it in the after-hook. Check OmO's `skill` requests by OpenCode skill ID, and OmO's own skill named like one as `omo:<name>`. Check a
  `skill_mcp` call as `skill_mcp` on `<server>_<operation>` before OmO runs it. Report
  `skill://<id>` as the base directory of an OpenCode skill without a file.
- [code-mode.ts](code-mode.ts) appends `codeModeGuidance` to the `execute` tool of every request
  that offers it, on the context, generate and compaction hooks, and reshapes only the request's
  copy. OpenCode suggests input blocks only for multi-line text and only with `full_codemode`, so
  models put shell commands, regexes and Markdown in template literals whose backticks, `${` and
  backslashes fail Code Mode's parse or silently change the text. The
  [domain scenario](../../tests/fixtures/domain-scenario.ts) checks that the guidance reaches the
  request once, never its wording, and that `codeModeExample` comes back verbatim from a host
  without `full_codemode`.
- Report OmO's text through [drift.ts](../drift.ts) only behind a fixed anchor, so error strings and
  user text stay quiet. A skill result that opens with `## Skill: ` but whose header `withSkillBase` can't
  read reports `skill header` drift once and still returns what it returned before.
- [value.ts](value.ts) owns tool aliases and the `path` / `filePath` round trip for
  read, write, and edit. Alias only names that differ: native `shell` is legacy `bash`, and native
  `patch` is legacy `apply_patch`, which takes the same `patchText`. `nativeArguments` restores
  the space native `patch` requires after a header's colon, which OmO drops when it rewrites a
  header's path.
  Never alias `subagent` and `task`: OmO registers its own `task`, and restoring history would
  rewrite its calls. `degradedMetadata` warns and drops incompatible top-level keys
  while keeping compatible keys.

## Regression coverage

- [Domain test](../../tests/domains.test.ts) runs the [CLI fixture](../../tests/fixtures/domain-scenario.ts).
  Start there for command rejection, hook fallback, metadata, MCP isolation, and disposal.
- The [mentions scenario](../../tests/fixtures/domain-mentions-scenario.ts) runs in the same test.
  Start there for what a bridged command sends: a refused command leaves the session's agent,
  model and history as they were, OmO's tagged part and goal marker leave one expansion and no
  marker, and a repeated command is two dispatches.
- [Discovery test](../../tests/discovery.test.ts) runs OmO's own commands through this bridge.
  Start there for `@{upstream}`, one expansion per turn, a project `review` that must not replace
  the host's, and a plugin's command that keeps its name across a reload.
- [MCP restart test](../../tests/mcp-retained.test.ts) restarts a host whose server holds its
  startup. Start there for how `watchMcpServers` treats tools registered before a server connects.
- [Read-only agents test](../../tests/read-only-agents.test.ts) has OmO's read-only agents write
  files. Start there for what the scratch rule allows, and for how a user's rules change it.
