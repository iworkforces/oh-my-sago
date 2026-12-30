# Source entry points

Server and TUI composition, user discovery, and the shared RPC contracts.

## Server lifecycle

- In [index.ts](./index.ts), register toast RPC before creating the bridge so the bridge
  has a toast emitter. Register it with `toastHandlers`, which every registration of the RPC
  shares. Register user discovery before initializing OmO.
- Right after toast RPC registration, call `warnUnqualified` from
  [qualification.ts](./qualification.ts). It warns once per process, across reloads and
  locations, when the host or the installed OmO is not in the manifest's `qualified` list,
  and never from a prompt hook. It and `status` share `qualification(host)`, memoized per host
  version, which also carries omsago's own version from the same manifest read.
- Report returned hooks outside `routedLegacyHooks` as unrouted, except the known exclusions in
  `unsupportedLegacyHooks` (`experimental.compaction.autocontinue`, not the compaction prompt
  transform). `omoReturnedHooks` is the routed subset OmO 5.1.184's factory returns. The bridge
  can route `shell.env` and `permission.ask`, but neither is expected from this factory.
  [omo-files.test.ts](../tests/omo-files.test.ts) checks that baseline in both directions; update
  it and its version together when qualifying a changed factory. `driftedHookSet` reports a missing
  expected hook once for a nonempty result. An empty result gets the separate no-hooks error
  instead. Keep startup warnings and drift in the shared notice store as well as on stderr.
  The drift notice has no location claim.
- Claim the `omo.no-hooks` and unrouted-hook notices for the location whenever setup meets their
  cause, also when the repeated warning doesn't log. The claim key is the location's directory and
  never leaves the process. Only at the end of a successful setup, set the unrouted hooks `status`
  and `inspect` report, set the setup phase `inspect` reports, and release the location's claims on
  causes it didn't meet this time. A notice goes, with a `withdrawn` event, only when its last claim
  does, so one location's fix never removes another's error; forget its warning key so a returning
  cause logs and raises it again. A failed setup releases nothing. Never claim or withdraw any
  other notice, except `omo.tmux-panes` below.
- Keep the registration's setup `phase` in the setup closure beside `reported`, not in any store
  shared across reloads, so a reloaded location answers with its successor's phase. It is
  `starting` from the moment the RPC is registered. It becomes `started` at that same end-of-setup
  point, after `bridge.start()` resolves, or `no-hooks` when OmO returned an empty hook set. A setup
  that throws never reports `started`.
- Load OmO as [index.ts](./index.ts) loads, never in `setup`. OpenCode imports an update while the
  running version still serves, closes that version and then sets the update up, so whatever loads
  in `setup` adds to the time without OmO's agents. Tool calls wait for that to pass, but OpenCode
  refuses the file access of a script that is already running, since its agent is missing. Don't
  bridge the gap by keeping the old agents registered: OpenCode takes the rules of the user's config
  away first, so such a script could edit what the user denies.
- Load OmO through `loadOmo` in [omo-runtime.ts](./omo-runtime.ts), whose Bun loader edits lines
  of OmO's runtime in memory: one `changes` entry per line, each with the export that marks it
  applied and its own drift message. One keeps a task waiting for a concurrency slot from timing
  out. Two have OmO find an agent's tool restrictions under any of its names: OmO looks them up by
  role but starts Metis, Momus and every renamed agent under a display name, so their children got
  no denial of edits and a user's rule that allows everything let them change the project.
  Four make the reviewer gate of OmO's ultrawork text, worded once per model family, name
  Oracle: the default one asked for a category, which runs Sisyphus-Junior, and the others named
  nobody. They change who reviews and leave the gate's triggers and rules as OmO words them.
  Another passes the tmux config OmO builds for its pane manager through the
  `tmuxConfigHook` of the input setup hands OmO. OmO attaches each pane to `input.serverUrl`, the
  fallback listener that answers 404, and with tmux on it takes that URL for a server in its own
  process and skips the health check that would stop it. So setup notes whether the config turned
  tmux on and returns the config with `enabled: false`: OmO opens, replaces and attaches no pane,
  and its `interactive_bash` tool and `tmux -V` check still read the config as written. When tmux
  was on, raise `omo.tmux-panes`, a `drift` notice without any address or credential, and claim it
  like the notices above. Don't clear OmO's in-process server marker, give OmO another `serverUrl`
  (it would guess a local port) or edit the user's config instead.
  Two hand Claude Code's command hooks to `runClaudeHook`, described below. One keeps a tool call
  from deleting the transcript that the hook of a parallel call is reading. One stays silent about a
  user's skill folder that isn't there; a folder that can't be read, a dangling link and a missing
  folder of OmO's, a project's or the config's are still reported. One turns off OmO's order to send
  a call again with valid JSON, which it gave whenever a result mentioned such an error: OpenCode
  never runs a call whose arguments it can't parse, so OmO only sees calls that ran. An entry's
  `imports` holds the import statement its replacement needs.
- [claude-hooks.ts](./claude-hooks.ts) runs Claude Code's command hooks through OmO's own runner.
  OmO starts a login shell for each, so every tool call waited for the user's profile once per hook.
  `runClaudeHook` reads what the login shell sets up once per directory, hook options and host
  environment, keeps it for 10 minutes and then starts hooks in that environment without startup
  files. That shell is still a login shell (`zsh -flc`, `bash --noprofile -lc`): a hook can ask
  whether it runs in one, and without `-l` bash reads `~/.bashrc` when its input is a socket, as a
  hook's is. A hook that is there to refuse a call must not go missing, so `runClaudeHook` first
  compares the login shell with a shell of that kind and keeps the login shell for a hook that could
  tell the difference:
  - A command that names a function, alias, builtin, program, named directory or variable that the
    shells don't share. Names are compared with their kind, and zsh's programs with their path, so
    an alias or function counts even when it has the name of a program that both shells know. In
    bash every function of the profile counts: the environment brings along one that the profile
    exports, but not what that function uses.
  - A command with a builtin that brings in text the command doesn't show: `.`, `source`, `eval`,
    `autoload`, `functions`, `typeset` or `declare`.
  - A command that ended with 126 or 127, which mean that it can't start or isn't found. It runs
    again in the login shell and stays there.
  - Every hook, when the login shell can't be read, when OmO's runner doesn't take the environment
    (the probe's own variable then goes missing), when part of it gets lost (OmO starts each shell
    through `/bin/sh`, and Debian's drops a function that a bash profile exports), or when the
    profile does what no command names: it sets shell options, a umask, limits, a trap, a function
    that zsh calls by itself (`chpwd`, `zshexit`) or a `DYLD_` variable, which macOS keeps from
    every shell.
- That comparison can still miss something rare. A command can put a name together at run time or
  write a function's name `ok?` as `ok\?`, and a bash profile can register a program with `hash`. Some
  state shows in no list: a file descriptor, a hard limit, a variable that is read-only or changes
  the case of its value (`typeset -xl`), a `zstyle`, a handler for unknown commands, a variable that
  only the shell itself reads (`NULLCMD`, or an `LC_ALL` that isn't exported) or a math function of a
  zsh module. Don't compare the loaded modules to close that last gap: setting up zsh's completion
  loads some that no hook uses, and every hook would start a login shell again.
- A hook's `args` arrive as written, but a `command` that is a whole shell line and no program runs
  without them, as OmO has always run it. A `timeout` counts in seconds, but never less than OmO's
  30 in a login shell, whose own start counts against it. Never put a value of that environment into
  a log, a notice or a command line.
- Give OmO `omoClient(bridge.input.client)` from [omo-client.ts](./omo-client.ts) as the input's
  `client`; the bridge's own client stays as it is. The legacy SDK resolves a refused prompt with its
  error response, and OmO's idle dispatcher counts a resolved send as sent, so a continuation for an
  unknown model read as dispatched while no turn ran. Only `prompt` and `promptAsync` of OmO's
  client reject, with the SDK's own error: the refusal's message, and its status and body as
  `cause`. A 204 and a completed reply resolve as before, and nothing retries or sends twice. The
  session's methods are bound: OmO's check for stale background tasks calls `session.get` apart from
  its session, where the SDK's own throws, so `background_task.staleTimeoutMs` never ended a task
  whose session read busy, such as one waiting on a script that hangs.
- Once OmO returns hooks, register subagent RPC (`list` and `watch`), then fetch legacy config.
  Merge discovered commands first so config commands win on name collisions; register domains
  before sessions, so a request's native tool definitions reach OmO before its system transform.
- Read OmO config only after OmO has had a chance to migrate older config files. Pass the domains
  the agents whose edits it denies, which OmO's merged agents no longer show. While its
  `sisyphus_agent.tdd` is on, register the test-first policy of [tdd.ts](domains/tdd.ts) right after
  the domains, so it joins the request beside the planning workflow. Pass sessions the domains'
  agent tuning and OmO's disabled hooks. Start the bridge last, after registration, with the
  background notification flag and task TTL from that config and the agent tuning.
- Defer each disposer as setup succeeds so a later failure unwinds earlier registrations.
  Move the async disposal stack to the host only after startup succeeds.
- Preserve reverse disposal: sessions, the test-first policy, domains, subagent RPC, event delivery,
  OmO (if it exposes a disposer), discovery, bridge request routing, then toast RPC. Abort in-flight
  watches before disposing the subagent RPC registration. OmO needs bridge request routing while it
  aborts child sessions during shutdown.
- Start in [user-discovery.ts](./user-discovery.ts) for home-directory command and skill discovery.
  It checks `~/.agents` and `~/.opencode`, skipping commands and skills the host already knows.

## TUI lifecycle

- In [tui.ts](./tui.ts), gate session creation, execution success, and session-scoped RPC toasts
  on the current route being a session with the same root as the event's session.
  Compare roots, not the exact session IDs. Unscoped RPC toasts bypass that check.
- Append [subagent-sidebar.ts](./subagent-sidebar.ts) to `sidebar.content` and pass the slot
  input through. Its session ID scopes subagent requests; it doesn't use the toast's family filter.
- Start with a cursorless `watch` for the snapshot, then pass the returned cursor to wait for
  changes. Fall back to polling `list` only on `rpc.method_not_found`. Cancel pending requests
  on session change or unmount. The sidebar shows the retry attempt and its scheduled local time.
- Give each watch a deadline past the server's `subagentWatchMs`. A watch that outlasts it is
  abandoned and asked again cursorless at once, with no warning. Other unexpected failures warn
  once. OpenCode gives a TUI plugin one `context.client` for the life of its context, so don't
  track client changes.
- Fetch retained notices after subscribing. An older server may answer `rpc.method_not_found`.
  A notice ID is shown once per TUI renderer, including across plugin reloads. Pace those notices
  so the host's single toast slot shows each one, and contain malformed data and handler errors.
  Keep the display timer, fetch, slot and subscriptions on the same disposable stack.
- Fetch `status` after subscribing, and again after each successful `notices` fetch, each `toast`
  with a `noticeID` and each `withdrawn`; abort the previous request so the latest wins. Never
  poll it. `rpc.unavailable` and transport errors on either fetch share one retry timer, which
  stops at the first answer. `rpc.method_not_found` (an older server) and a malformed answer set
  none, and an older server keeps today's toasts and no indicator. A `withdrawn` removes that ID
  from the queue and shown set. Ignore it in requests already in flight, but allow a later live
  notice or a new request to show it again.
- [compatibility-status.ts](./compatibility-status.ts) reads `protocol` and `version` loosely
  first and adds a TUI-only `mismatch` notice when the version differs from `omsagoVersion()` or the
  protocol from `statusProtocol` (a `status` answer) or `inspectionProtocol` (an `inspect` answer).
  It parses the body with `compatibilityStatus` or `compatibilityInspection` only for the same
  protocol, and keeps the mismatch next to whatever can still be decoded: alone for another
  protocol, or when a server of another version sends a body this build cannot read. Never add
  `mismatch` to `noticeKinds`.
- Append the indicator to `prompt.footer.status`: the prompt footer renders on the home route and
  in a session, while `home.footer` and `session.composer.top` each cover one route. It shrinks
  and truncates so the host's footer hints keep their width. It stays hidden while no notice is
  active, and clicking it opens the same dialog as the palette command. `refreshStatus` never
  closes that dialog, so a healthy snapshot with no notices stays open.
- Register the palette command from an `app` claim's render, because a keymap layer needs the host's
  render owner, in `global` mode so the palette's modal mode reaches it. It keeps the id
  `omsago.compatibility.status`, is titled "Inspect omsago compatibility" and has no `enabled`
  check, so it works with no active notice.
- Each opening, from the palette or the indicator, resets the dialog to `reading`, abandons the
  previous opening's request and sends exactly one `inspect({})`. Its `location` is `{ directory }`
  of the open session (`context.data.session.get(sessionID)?.location.directory`), and none on the
  home route or a plugin route. A session whose record is not loaded has no directory: send
  nothing and show `unloaded`, never the default location's answer. Abort the request on a newer
  opening, on the dialog closing, on unmount (deferred on the same stack) and on navigation: an
  effect on the route, registered in the `app` claim's render, which also closes the dialog. No
  timer, poll or retry exists for it, and an answer after any of those is dropped.
- On `rpc.method_not_found`, ask `status` with the same options and show the setup phase as
  unknown. The outcomes are `reading`, `answered`, `unloaded` (no request), `unavailable`
  (`rpc.unavailable` or a transport error), `unsupported` (`status` is missing too) and `malformed`
  (anything else, with one `console.warn`). None of them changes the footer indicator, `active`,
  the retry timer or the server's retained notices, and a failed opening never shows an earlier
  snapshot.
- The dialog is read-only. It lists identity rows (Setup, omsago, OpenCode, OmO, Unrouted hooks)
  apart from the notice rows, which follow a heading that names every location on the server and
  run most severe first, in server order within a severity. An empty Unrouted hooks list reads as
  none only once setup has finished: it reads as not known yet while the phase is `starting`, and
  as none reported when the server has no phase. One list scrolls by keys and wheel, with a
  scrollbar, within the rows the host leaves under a dialog, and a click closes it unless it ends
  a text selection. Keep the status request, the inspection request, retry timer, claims and any
  open dialog on the same stack.

## RPC and shared types

- [toast.ts](./toast.ts) owns the legacy toast body, the RPC event payload and the retained
  notice store. The `omsago` RPC serves `notices({})` on mount and emits live `toast` events.
  Only retained compatibility notices have `noticeID`; only ordinary toasts may have `sessionID`.
- Every retained notice has a kind from `noticeKinds` and that kind's fixed title from
  `noticeTitles`, which the live toast carries too. A title never holds user text.
- The same RPC serves `status({})`: `statusProtocol`, omsago's version, the host and OmO versions
  with their qualified flags, the qualified lists, the sorted unrouted hooks and the active notices
  with ID, kind, title, variant and message. Keep paths, prompts and other user text out of it, and
  change `statusProtocol` when its shape or meaning changes. Add methods and events to this RPC;
  an older server answers an unknown method with `rpc.method_not_found`, but an unknown RPC id
  with `rpc.unavailable`.
- The same RPC serves `inspect({})`: `inspectionProtocol`, omsago's version, the host and OmO
  versions with their qualified flags, the qualified lists, the sorted unrouted hooks, the active
  notices and the registration's setup `phase` (`setupPhases`: `starting`, `started`, `no-hooks`).
  It has its own strict schema, `compatibilityInspection`, and its own protocol number, changed when
  its shape or meaning changes. Keep directories, claim keys, prompts and error text out of it.
  Leave `status`, `notices`, `statusProtocol`, `compatibilityStatus` and the
  `compatibility.notices.v1` and `compatibility.raisers.v1` layouts unchanged, because older TUIs
  still read them; an older server answers `inspect` with `rpc.method_not_found`. `toastHandlers`
  builds both `status` and `inspect` from one source, which also carries the phase.
- `withdrawNotice` releases one claim and emits `withdrawn({ noticeID })` when it removes the
  notice. A notice retained without a claim is never withdrawn. Builds share the
  `compatibility.notices.v1` store across reloads, so don't change its layout: claims and the
  emitters that know `withdrawn` live in the separate `compatibility.raisers.v1` registry, and a
  reader gives an older build's untitled notice the kind its ID starts with.
- [subagents.ts](./subagents.ts) owns the `omsago.subagents` methods and shared row types.
  The server delegates both methods to the bridge: `list({ sessionID })` returns rows, and
  `watch({ sessionID, cursor? })` returns `{ cursor, rows }`. Rows are active descendants
  (running, retrying, or waiting), oldest first, and may include `retry: { attempt, next }`.
  A waiting row may include `work`: only the kinds of its own background work, in
  `BackgroundWorkKind` order, never commands, job IDs, or paths.
- `subagentWatchMs` is the longest the server holds a `watch`. When it passes, or the caller or
  the bridge stops waiting, `watch` answers the unchanged (or current) `{ cursor, rows }` instead
  of failing, so both bounds stay off the wire. Until the first seed lands it answers like `list`
  and changes its cursor once the seed does.
- Use [enums.ts](./enums.ts) for shared discriminators and [hooks.ts](./hooks.ts) for hook names
  checked against the native and legacy SDKs. Keep dynamic wire keys with the schema or
  protocol that owns them; ordinary typed object properties do not need separate constants.
- Change the shared RPC definitions rather than duplicating payloads in either entry point.
