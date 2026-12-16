# oh-my-sago

[![GitHub release](https://img.shields.io/github/v/release/iworkforces/oh-my-sago?label=GitHub%20release)](https://github.com/iworkforces/oh-my-sago/releases/latest)
[![npm version](https://img.shields.io/npm/v/omsago?label=npm)](https://www.npmjs.com/package/omsago)

`oh-my-sago` (`omsago`) is an [OpenCode](https://github.com/anomalyco/opencode) server plugin that runs the installed
[oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) runtime through a compatibility bridge. It reuses `OmO's` agents,
prompts, tools, hooks, and managers.

## Installation

Add the npm package to `plugins` in your [OpenCode](https://github.com/anomalyco/opencode) `opencode.json` or
`opencode.jsonc`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["omsago@latest"]
}
```

[OpenCode](https://github.com/anomalyco/opencode) installs the package from npm; no global install is needed. If npm 12 reports that it blocked
the `omsago@1.1.121` postinstall script, you can leave it blocked: it only created an empty
`~/.omsago/omsago.json` file that the plugin does not read.

If you installed omsago globally with npm, run `omsago --version` to check that installed version.

Use a specific version such as
`omsago` to pin it. Do not load `oh-my-openagent`
alongside `omsago`; it starts OmO itself. [OpenCode](https://github.com/anomalyco/opencode) watches for config changes.
To force a reload, run `/reload` in the TUI or `opencode reload` from a shell.

OmO retains ownership of its own configuration and migrations. In its shared
`.omo/omo.json` or `.omo/omo.jsonc`, [OpenCode](https://github.com/anomalyco/opencode) engine settings belong under the
literal `[opencode]` key. For example:

```json
{
  "$schema": "https://raw.githubusercontent.com/code-yeongyu/oh-my-openagent/dev/assets/omo.schema.json",
  "[opencode]": {
    "$schema": "https://raw.githubusercontent.com/code-yeongyu/oh-my-openagent/dev/assets/omo.schema.json",
    "agents": {
      "sisyphus": {
        "displayName": "Sago",
        "model": "openai/gpt-6.3-astra",
        "variant": "xhigh",
        "reasoning": "xhigh",
        "reasoningEffort": "xhigh"
      }
    }
  }
}
```

Select a model available in your [OpenCode](https://github.com/anomalyco/opencode) installation. Provider credentials stay
with [OpenCode](https://github.com/anomalyco/opencode); the bridge does not implement another authentication system.

Named and category-based OmO subagents use the model OmO selects. A configured
reasoning effort or a variant selected for the launch takes precedence over the
`xhigh` default. If the model does not offer `xhigh`, its normal settings apply.

By default, OmO runs up to five background tasks per model. When all five slots
are busy, the next task waits until a slot opens or the task is cancelled.
omsago skips OmO's queue timeout when loading the runtime. It leaves configured
concurrency limits and inactivity timeouts for running tasks unchanged.

Agent `providerOptions` override OmO's generated defaults; a selected variant
or per-turn setting still takes precedence. In OmO 5.1.101, put a custom
thinking budget in `providerOptions.thinking` under your `[opencode]` agent.
OmO may drop a top-level `thinking` during config migration and still filters
thinking out for models that do not support it.

OmO's `sisyphus_agent.tdd` asks its plan agent for TDD-oriented planning. While it is on,
omsago also gives Sisyphus and Sisyphus-Junior a test-first policy: write or extend a failing test
before changing behavior, make it pass with the smallest change, then refactor. As in OmO, it is
on unless your config turns it off:

```json
{
  "[opencode]": {
    "sisyphus_agent": { "tdd": false }
  }
}
```

OmO reads the user's file, then each project's, then the selected profile's blocks. The last
`sisyphus_agent` section OmO keeps applies whole, so a later section that leaves out `tdd` turns it
back on.

## [OpenCode](https://github.com/anomalyco/opencode) sidebar

The single server config entry also enables the sidebar and toasts. The
[[OpenCode](https://github.com/anomalyco/opencode) CLI](<https://opencode.ai/docs/cli/plugins>) discovers `omsago/tui`
from the connected server's plugin list, including when the server is remote.
Do not add a second `omsago` entry to `cli.json`; that list is for CLI-only plugins.

In the session sidebar, **Subagents** appears below **Todo** when the open session
has active subagents at any depth. The sidebar watches for status, model, and
reasoning variant changes. It polls about once a second only when the server
does not expose the watch method. Each row disappears when its own work ends,
even if its descendants are still active. A waiting row names the kinds of work
the subagent itself waits for, such as a shell or video generation; work a
descendant started stays on that descendant's row. `default` means [OpenCode](https://github.com/anomalyco/opencode)
did not select a named reasoning variant. No tmux configuration is needed.

## Implemented server behavior

- The public OmO `omoPlugin` factory supplies agents, commands, MCP configuration,
  custom tools, and lifecycle cleanup.
- Native domain registrations translate tool schemas, tool input/output hooks,
  permission checks, shell environment hooks, and legacy configuration changes.
  Tool execution still uses the original OmO validators. Legacy hooks and rules
  see the native shell as `bash` and the native `patch` as `apply_patch`, and
  OmO's own tools are hidden by the rules for their legacy action, so OmO's
  global `task` denial hides its `task` tool from every agent it does not
  allow, such as native Build. The messages OmO reads use those legacy tool
  names too. Tool definitions are the exception: OmO writes them into the
  system prompt as the tools to call, so for each request it gets the native
  tools that request offers, under the names the model is offered. Edits from a legacy TodoWrite after-hook reach the model without
  replacing the native todo list.
  [OpenCode](https://github.com/anomalyco/opencode) publishes the list when the tool completes, so a slow configured
  post-tool hook also delays the sidebar update.
- Session hooks adapt prompts, message and system transformations, generation
  parameters, request headers, and compaction context. Unchanged native media,
  signed reasoning, and provider metadata are retained.
- A generated legacy SDK client routes discovery, session operations, prompts,
  cancellation, status, messages, and compaction to native v2 APIs. Native events
  are translated for OmO's existing managers.
- [OpenCode](https://github.com/anomalyco/opencode) starts one plugin instance, and so one OmO runtime, per directory, but
  publishes every directory's session events on one bus. Each instance translates
  only its own directory's sessions, so one finished turn produces one
  `session.idle` and at most one todo-continuation countdown and prompt.
- An [OpenCode](https://github.com/anomalyco/opencode) session can go idle while work it owns still runs, such as a
  background shell or a Code Mode script that outlived its call, and that
  work's notice wakes the session again. omsago holds back `session.idle` and
  keeps reporting the session busy until it goes idle with none of its own work
  left, except to let a root parent take OmO's notice, as described below.
  Otherwise OmO would complete a background task early, then abort and delete
  its session while the subagent was still working.
- [OpenCode](https://github.com/anomalyco/opencode) reports a finished subagent to its parent by itself, and that report
  wakes an idle parent at once. OmO's background task notice would then find the
  parent busy and wait for that turn to end, for up to a minute. So when a child
  session that OmO created goes idle while its parent is idle, or a child running
  a background task OmO's tools reported, and not since continued in a
  synchronous `task`, goes idle while its root parent is busy or waits on its
  own background work, omsago sends OmO the child's `session.idle` and `idle`
  status first and holds the child's turn open. OmO completes the task by
  aborting the child, which answers `false` and leaves the turn alone, then
  prompts the parent with its notice. That notice, and no other prompt to the
  parent, ends the hold, so the model reads OmO's notice with [OpenCode](https://github.com/anomalyco/opencode)'s report
  right behind it, in the same step. A busy parent's turn can still start a
  step in the millisecond or so between the notice and the report, and then
  reads the notice one step early: [OpenCode](https://github.com/anomalyco/opencode) hands a running turn its new input
  at each step with no plugin hook to wait on. A notice that names only other
  tasks leaves the child held for its own. omsago tells tasks apart by the id
  OmO's tools report for the child, or name in a retry notice, and otherwise by
  the description in the child's title. A task OmO launched before it could
  start goes to the child OmO later starts with that task's title and prompt,
  oldest launch first, so tasks that start out of launch order still find their
  own children. A retry session that took another task's launch gives it back,
  with every launch taken after it, once OmO's notice names the session. A
  child that runs a synchronous `task` takes no launch. A launch is dropped
  once OmO's notice names its task as ended, or once `background_cancel` or
  `/stop-continuation` cancels the task without a notice. `/stop-continuation`
  counts only when OmO's stop guard notes the stop in the session's
  continuation marker, also when a later hook fails, and then drops the
  launches of the session and of the tasks OmO runs below it, but not those of
  a child that runs a synchronous `task`. If a notice was lost, omsago can
  discard the launch record after 30 minutes (or `background_task.taskTtlMs`
  if longer) once OmO has had a chance to check its queue. It keeps the record
  while OmO still lists the task as pending or running. A child known only by its title never
  goes with a task OmO reported for another
  child, and one titled without a description goes with any other task's
  notice. A tool call still running when the plugin reloads reports to the
  instance that took over. If OmO does not abort the child within 1 second of
  that idle, or does not prompt the parent within 6 seconds of the abort or of
  its latest notice to the parent, the turn ends as usual. OmO spaces its
  prompts to one parent at least 2 seconds apart and may take 2 seconds more to
  retry, which those 6 seconds leave room for. OmO reads the idle of a task
  younger than 5 seconds only once the task is 5 seconds old, so for such a
  task the 1 second starts then. Input that reaches the held child continues the
  same turn, and the child reports busy again. A child with an active `/goal` is
  not held, because the goal can continue its turn. Without [OpenCode](https://github.com/anomalyco/opencode)'s goal
  plugin, children are held as usual. A child whose goal cannot be read is not
  held, and omsago logs the first of such failures in a row. When OmO's config
  disables its `background-notification` hook, OmO sends no notices, so omsago
  holds no child's idle. omsago reads OmO's config files the way OmO 5.1.96
  does, with the same JSONC parser, and leaves out a file OmO cannot parse.
- When OmO aborts a child it created while the child's root parent is busy or
  waits on its own background work, the parent reports `idle` to OmO until OmO's
  notices have named every child it aborted this way, or its last notice
  arrives, the one OmO sends once none of the parent's tasks still runs. The
  wait lasts at most 6 seconds past the latest such abort or notice. Other
  prompts to the parent, and notices of other tasks, leave it reporting `idle`.
  OmO then sends the notice at once instead of waiting for the parent's turn or
  work to end, and [OpenCode](https://github.com/anomalyco/opencode) steers it into a running turn. This also covers a child
  that finishes while its parent is busy with another child's report. An abort
  from the parent's own work, such as a synchronous `task` collecting its
  result, leaves the parent's status alone, and a parent that is itself a
  child keeps reporting busy while its own work runs. When several children
  finish at once, a later one whose notice takes longer than these bounds
  still reports first.
- OmO records a background notice without a reply when the parent was active
  moments ago, then sends it again a few seconds later to wake the parent,
  alone or merged with newer notices. When OmO wants the notice answered,
  omsago wakes the parent for it at once, unless [OpenCode](https://github.com/anomalyco/opencode)'s report of a child
  the notice releases is about to. Each notice is recorded once: a repeat of
  one still waiting in [OpenCode](https://github.com/anomalyco/opencode)'s inbox only wakes the parent, and one the
  parent answered, or is answering in a running turn, is left out of the new
  prompt. A notice whose turn ended without an answer is recorded again.
  omsago remembers notices for 10 minutes, well past OmO's last resend.
- [OpenCode](https://github.com/anomalyco/opencode) also reports the children of OmO's synchronous `task` and `look_at`,
  whose tool result already gave the parent the child's answer. omsago leaves
  such a report out of the parent's model requests, unless it alone started the
  turn. It stays in the session history.
- Native compaction start and failure reach OmO as
  `session.compaction.started` and `session.compaction.failed`. OmO's model
  fallback uses them to hold its timeout and error handling while a compaction
  runs, and to resume once it fails.
- OmO's `session_list`, `session_read`, and `session_search` tools first try a
  global SDK client at the plugin's `serverUrl`. omsago gives OmO a loopback
  address that answers every request with `NotFoundError`, so these tools fall
  back to the plugin client, which reads sessions from the native v2 APIs. All
  instances in the process share that address, and it stays up for the reload
  hand-off window after the last of them closes. A runtime that was reloaded
  away therefore still reaches the plugin client rather than falling back to
  OmO's own file storage. OmO keeps the plugin client of the instance it set up
  last, so every location's session tools go through that one. When the host
  unloads that instance's location after it has been idle
  (`experimental.location_idle_timeout`, an hour by default), a session tool call
  from another location is answered at once by an open bridge, for the
  session's own location, rather than waiting out the hand-off window and
  failing with HTTP 503.
- Tools that OmO's configuration turns off in `tools`, such as `grep_app_*` or
  the task tools that its task system replaces, become native deny rules, so the
  model does not see them. OmO's per-agent permissions can still allow them.
- When [OpenCode](https://github.com/anomalyco/opencode) reloads, it rebuilds every
  loaded location. Tool calls already under way can still be running in the old
  OmO runtime, and OmO aborts its running background children when disposed.
  A closed instance forwards those client calls to the newer instance for the
  same directory, waiting up to 10 seconds for it to open and failing with HTTP
  503 only if none does. A late call from the old runtime can still prompt or
  abort the session it names. The hand-off matches calls by method, path, headers, and
  body, not by omsago's internal client address, so instances of different
  omsago versions can hand calls to each other. The next instance in the same
  directory also takes over children still under the same parent, waits for
  a session's own background jobs that haven't reached a later idle, and the
  original admissions of recent OmO notices. A notice resent after reload
  doesn't start a second turn. An instance that stops before restoring a
  handoff offers it again for the time left.

The native CLI integration suite exercises a real OmO agent turn and skill,
protected writes, synchronous delegation, background completion and failure,
interruption, and replacement/unload/reload. It also checks that, through a
host-wide reload, background children report only to their own parent in each
of two loaded directories. Models are deterministic local fixtures; the tests
do not use credentials or call a model service. A failed background model can
take about 30 seconds to settle because OmO's existing manager confirms
generic idle errors over multiple observations.
The `qualified` field of `package.json` lists the exact OpenCode and OmO versions omsago
is checked against. On startup omsago warns once per process if the running OpenCode or
the installed OmO is not listed, and an unlisted OpenCode keeps prompt images as the original bytes.
Compatibility notices also appear once per TUI, including when the TUI opens after
server setup. The prompt footer names an active notice on the home screen and in a session, and
only while one is active; click it to open the compatibility dialog. The command palette opens
the same dialog with "Inspect omsago compatibility", at any time, with or without a notice. Each
time it opens, it asks the server of the location you have open (the open session's directory, or
the default location on the home screen) for a fresh snapshot. A session the host has not loaded
yet has no directory to ask, so the dialog says to open it again. The dialog shows the omsago,
OpenCode and OmO versions with whether each is qualified, the setup phase (starting, started, or
started without OmO hooks), the hooks omsago does not route (an empty list reads as none only
once setup has finished) and the active notices of every location on the server, or "No active
notices". A server too old for the snapshot answers with its status instead, and the phase shows
as unknown. The TUI also reports when it and the server load different omsago versions.
If omsago reports that OmO didn't start, remove the separate OmO entry
from your OpenCode plugins; omsago already loads it.
Two separate compatibility checks vary one dependency at a time: the
[host check](.github/workflows/host-compat.yml) runs each listed OpenCode CLI with the locked
plugin dependencies; the [OmO check](.github/workflows/omo-compat.yml) runs each listed OmO
against the pinned CLI and checks real delegation and completion. Each weekly run also checks,
one job per release, every stable release published after the highest listed one, in semver
order and without prereleases or development snapshots. npm's `latest` tag no longer picks
what runs. At most 6 releases of a package run: the oldest ones and the newest. The
[joint check](.github/workflows/joint-compat.yml) runs queued delegation, the planning workflow
and the test-first policy with every listed pair, with each new release of one package and every listed version of the
other, and with the newest new pair. `bash scripts/omo-compat.sh candidates` and
`bash scripts/joint-compat.sh candidates` print the releases or pairs a run would select as
JSON, without installing anything. To reproduce an exact pair locally, run
`bash scripts/joint-compat.sh exact 2.4.6 5.1.101`. A version that was never published fails at
once with exit status 3, a package missing from the registry with 2, and a registry that still
fails after three attempts with 4. CI also runs the matching check for each version a change
adds to the `qualified` list: the host check for an added CLI, the OmO check for an added OmO, and
the joint check for each pair an addition creates. A change that adds nothing runs none of them.
A change is compared with its pull request's base, a push's previous tip or the merge base with
the default branch; without any of them, such as the first push to the default branch, every listed
version counts as added.
Each new release runs promoted: the run lists it in the `qualified` field of a scratch copy of
the checkout, as it will be once promoted, and never changes the real manifest or lockfile. A
new OpenCode CLI also keeps an unlisted run from the workspace checkout, which covers the
original-bytes image fallback, and its promoted runs first type-check omsago's sources against
that release's own `@opencode/*` packages and `effect`. `bash scripts/host-compat.sh listed 2.4.6`
runs a host check locally; use `unlisted` and `promoted` for a release the list does not name.
Each run ends with one JSON verdict naming the versions, whether they ran as qualified, the
failing stage (`install`, `identity`, `types`, `scenario` or `notices`), its cause and the result.
The cause is `infrastructure` when an install still failed on a network or registry error after
up to three attempts, with one five-minute retry budget shared by every install of the run, and
`candidate` for any other failure: an unmet peer, a version the registry cannot resolve or a
lockfile mismatch is never retried. The workflows add it to the
job summary and upload it as an artifact; locally it is the last line on stdout, and
`OMSAGO_COMPAT_VERDICT=/absolute/path.json` also writes it to that file.

## Compatibility boundaries

omsago does not start OmO's own TUI or manage tmux panes. The sidebar and toasts
use [OpenCode](https://github.com/anomalyco/opencode)'s native TUI. OmO workspace adapters are not ported.

The client facade is deliberately limited to implemented routes. Unsupported
legacy calls return an error, usually HTTP 501, rather than an empty successful
response. Legacy message reads support `limit` and `before`, and return
`x-next-cursor` when an older page is available. Pages cover the native context
window, not the full pre-compaction archive.

The legacy todo endpoint reads the latest completed native TodoWrite, even if
omsago did not observe the write. The bridge checkpoints the list when it
observes compaction. If a compaction hides the write and the bridge has no
matching checkpoint, the lookup fails instead of reporting an empty list.

OmO's configuration hook receives agents, the selected model, and commands
from the native runtime, not your merged `opencode.json`. After startup,
`skill_mcp` can load a skill from its resolved local Markdown file. The bridge
passes individual files, not parent directories or remote source URLs. OmO's
`skill` tool and `load_skills` also load OpenCode's own skills that have no
file, such as `OpenCode`; the `skill` tool reports OpenCode's `skill://<id>` as
their base directory.
OpenCode still applies your MCP, permission, default-agent, and formatter
settings natively:

- Your `default_agent` stays the default when it names a primary agent. OmO
  turns `build` and `plan` into hidden subagents, so naming either one leaves
  OmO's default in place.
- Your permission rules come after OmO's per-agent rules, so a deny of yours,
  for example for `webfetch` or an `external_directory` path, overrides
  OmO's allow.
- OmO's own permission defaults, such as its allows for `webfetch` and
  `external_directory`, no longer override a rule that an agent already has for the
  same action, such as the host's default for the action or your `ask` for
  `webfetch` in the agent's definition. They apply only to agents without one, and
  OmO's denials still narrow what an agent allows. An agent's own tool toggles and
  permissions come last.
- Your `skill` rules name OpenCode's skills by ID, also when OmO's `skill` tool
  loads them by name. OmO's own skills are checked by name, and one named like
  an OpenCode skill's ID as `omo:<name>`: OmO's `browser` is checked as
  `omo:browser`, so OpenCode's rule for its in-app browser skill does not block
  it. An OmO skill with exactly the name of an OpenCode skill is checked as that
  skill's ID. `task`'s `load_skills` injects skills without these checks.
- A call through `skill_mcp` is checked as action `skill_mcp` on
  `<server>_<tool>` (or the resource or prompt it reads), spelled as OpenCode
  spells MCP tool actions. A rule such as
  `{ "action": "skill_mcp", "resource": "sqlite_*", "effect": "deny" }` stops
  the calls to one skill's server.
- An MCP server you define keeps your definition when OmO's configuration has
  one with the same name. omsago logs a warning and does not use OmO's.
- OmO's `explore` replaces OpenCode's read-only explore agent but can still
  use skills, Code Mode, and your MCP servers, including ones that connect
  later. It still cannot edit or delegate, and it keeps OmO's selection of LSP
  tools and its `grep_app` denial. A server named after the tools of
  OpenCode or a plugin, such as `automation` or `session`, stays unavailable
  to it.
- On OpenCode 2.4.5 the host starts a step, and so reports a model, only once
  the provider streams its first content, or when an attempt that failed before
  streaming is about to be retried. Until then a running subagent row has no
  model, and the sidebar shows "Model pending". The host also announces nothing
  when it sends a retried attempt, so omsago reports a session as busy again
  once the retry's scheduled time has passed.

File edits use OpenCode's native `edit` tool and its configured formatter.
If you enable OmO's `hashline_edit`, omsago warns and keeps the native editor:
OpenCode 2.4.5 gives a plugin tool no authorized file target, which
the replacement would need. Use the native `path`, `oldString`, and
`newString` arguments; hashline operations are not supported. Formatter
commands, environment values, and `file_edited` hooks are not copied into the
legacy client.

OmO's toasts carry no session, so omsago names the session whose OmO hook
requested one, and the TUI shows a toast that names a session only while that
session or another session of its family is open. A toast from a session in the
background, or one that arrives while no session is open, is dropped instead of
showing in the session you are working in. omsago's own toast on a new or
finished session follows the same rule. A toast from OmO work that outlives the
hook which started it, such as a timer or a background-task poller, names no
session and shows whatever is open: one OmO poller serves every session's
background tasks, so its toasts cannot be traced to the right one.

OmO keeps some clients in module-level state that the most recently started
instance replaces, including the client behind its session tools and its
background-task toasts. When one [OpenCode](https://github.com/anomalyco/opencode) process runs OmO for several
directories at once, those features can use the client of the directory that
started last. omsago cannot scope that state without changing OmO.

Cancelling an SDK request and interrupting a session are different operations.
An already-aborted SDK request does not start the route. Aborting a request
in flight stops the caller waiting, and OpenCode 2.4.5 interrupts the native
call. If a prompt changes session permissions before an abort, that change
stays in place; the bridge does not send the subsequent prompt. Use
`session.abort` to request a session interruption.
An interrupted turn reaches OmO as a `session.error` with an abort, not as a
separate stop event. Live permission requests reach OmO's notification hook;
the notification does not answer the request or change the native decision.
Requests missed during a disconnect are not replayed. Permission replies and
questions are not forwarded as events; OmO still sees questions through its tool hooks.

Commands support text templates, `$ARGUMENTS`, positional arguments, and
agent/model selection. Quotes group positional arguments, the highest numbered
placeholder takes the remaining arguments, and a template without placeholders
appends nonblank input after a blank line. Legacy command subtasks and shell/file expansion fail
explicitly. Native v2 features without a legacy equivalent, and legacy hooks
without a v2 equivalent such as compaction autocontinue, are not claimed as
compatible.

Legacy `chat.params` hooks can remove request-level settings and replace their
provider options. [OpenCode](https://github.com/anomalyco/opencode) chooses the model and variant before this hook runs
and applies model defaults afterward. A late variant change, or deletion of a
configured default, does not change that native selection or default.

Legacy prompt `tools` maps are appended to the native session's permission
list. Later maps do not remove omitted rules. [OpenCode](https://github.com/anomalyco/opencode) exposes one list and
does not distinguish rules added by the bridge from native rules.

OpenCode supplies the Effect and plugin runtimes; do not bundle a second
Effect. The [packed consumer check](.github/workflows/consumer-compat.yml)
uses strict npm peer resolution with a profile for each OpenCode release in the `qualified`
list and one for development. A release profile takes Effect from that release's
`@opencode/plugin`, OpenTUI from the `@opencode/theme` that SDK requires, and the oldest
`solid-js` omsago accepts:

| Profile        | Effect | `@opentui/core` and `@opentui/solid` | `solid-js` |
| -------------- | ------ | ------------------------------------ | ---------- |
| OpenCode 2.4.6 | 4.1.0  | 0.9.13                               | 1.9.17     |
| Development    | 4.2.1  | 0.9.17                               | 1.9.20     |

Server-only consumers need Effect, not the renderer peers. For `omsago/tui`,
use all three renderer peers from the same profile as the host.

## Development

```sh
bun run typecheck
bun run lint
bun run format:check
bun run build
bun test
```

Tests isolate HOME, XDG directories, workspaces, subprocesses, and ephemeral
localhost ports. They close owned servers and remove temporary scenario roots.
`dist/` is generated by the build; the package exports both its root and `/server`
entry points from `dist/index.js`.

The bridge is MIT-licensed. `oh-my-openagent` remains a separate dependency under
its [Sustainable Use License](https://github.com/code-yeongyu/oh-my-openagent/blob/dev/LICENSE.md);
this repository's license does not relicense upstream code.
