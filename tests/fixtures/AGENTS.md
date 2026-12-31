# Shared OpenCode fixture harness

This harness runs compatibility scenarios against the installed OpenCode CLI.
Use the [root guide](../../AGENTS.md) for repository-wide checks.

## Scenario and fixture owners

- [Client tests](../client.test.ts) run the [bridge scenario](client-scenario.ts) and
  [todo restart scenario](client-todo-scenario.ts) with [client-plugin](client-plugin/).
  The [client-plugin guide](client-plugin/AGENTS.md) owns individual probes and their matching JSON changes.
- [Discovery tests](../discovery.test.ts) run the [discovery scenario](discovery-scenario.ts);
  [discovery-plugin](discovery-plugin/) wraps the server entry for command and skill discovery.
  [discovery-commands.ts](discovery-commands.ts) runs OmO's own commands through the bridge: `git`
  keeps its literal `@{upstream}`, a project command reaches the model as one expansion per turn,
  also when run twice in a row, and a project `review` leaves the host's own `review` with its
  description and text. The plugin's `discovery-requests` command writes the user texts of every
  model request to `discovery-requests.json`. The [reload scenario](discovery-reload-scenario.ts)
  runs [discovery-command-reload.ts](discovery-command-reload.ts): the plugin registers `shared`
  before OmO while the workspace's `native-owners.json` lists it, so the bridged `shared` yields
  while it is listed, takes the name after a reload that drops it, and yields again after one that
  restores it, and a `bridged-only` control runs through OmO in every phase.
- [Domain tests](../domains.test.ts) run the [domain scenario](domain-scenario.ts) for native
  registration and legacy hooks with [domain-plugin](domain-plugin/), the host default.
  The [mentions scenario](domain-mentions-scenario.ts) uses
  [domain-mention-plugin](domain-mention-plugin/) to check file and agent mentions through SDK
  prompts and commands. [mention-command-cases.ts](mention-command-cases.ts) merges in two case
  modules. [mention-command-flow.ts](mention-command-flow.ts) holds the dispatch cases: refused
  commands with a count of how often the hook ran for each, inline controls, and an emulation of
  OmO's tagged part with its once-per-identity dedupe, which here never expires.
  [mention-command-goal.ts](mention-command-goal.ts) holds the goal-marker cases and the plugin's
  own consumption of the marker in `chat.message`. The plugin adds a second model and the check
  commands the flow module defines. The provider's texts are one set across cases, so a case that
  keeps its marker must not produce the hook text of one that consumes it.
- [OmO integration](../omsg.test.ts) runs the [omsago scenario](omsago-scenario.ts), with
  [delegation](omsago-delegation.ts), [lifecycle](omsago-lifecycle.ts) and
  [locations](omsago-locations.ts) helpers. The last adds a second location to the host and checks
  that OmO's `session_list` shows each location its own sessions and none of the other's, then
  unloads the second location through the host's debug API and checks that the first still does.
  [omsago-plugin](omsago-plugin/) wraps the real server entry and records setup and cleanup;
  [provider-plugin](provider-plugin/) scripts the model responses for that scenario. Its
  `fixture-wait-reports` command waits until a parent holds reports from a given number of
  children, as the twin `call_omo_agent` probe needs, or, with a source after the count such as
  `1 shell`, that many reports from that source. The waiting-parent probe uses it to end once its
  own shell reported, after OmO's notice and the child's report arrived in one step.
  [omsago-tmux.ts](omsago-tmux.ts) puts a `tmux` of the scenario's own first on `PATH`, with
  `TMUX` and `TMUX_PANE` set, so OmO sees itself inside a tmux that logs each call and no real
  server is involved. With OmO's panes off, as by default, the log stays empty and no `tmux`
  notice exists. The scenario then turns `tmux.enabled` on in the workspace's OmO config and
  reloads: a synchronous and a background task still run in children of their own and report,
  tmux hears only OmO's `-V` check through them and through every later reload, and one `tmux`
  notice, with no address in it, stays until a reload with the panes off withdraws it. The host
  stops with no notice left, so the canaries' notice gate needs no entry for it.
  The duplicate startup case in [omsago-lifecycle.ts](omsago-lifecycle.ts) uses the RPC checks in
  [omsago-duplicate.ts](omsago-duplicate.ts). It runs two hosts before the main one starts,
  so before the fake `tmux` is on `PATH`. The first has two distinct OmO entries in a legacy
  `plugin` array of the workspace's `.opencode/opencode.json`, which only OmO reads here because
  the host's project config is off. OmO's factory then returns no hooks: `inspect` says `no-hooks`,
  `status` lists no unrouted hook, `omo.no-hooks` is retained once with no hook-set drift notice,
  and the user's own agent stays while none of OmO's appears. Removing the entries and reloading
  runs setup again and changes nothing, since OmO scans a directory once per process. The second
  host starts on the same workspace and starts OmO, and so do one entry and one entry named twice
  in two more locations of it. The first host reports under `duplicateHostName` of
  [omsago-receipts.ts](omsago-receipts.ts), and only it may hold `omo.no-hooks`.
  The [queue scenario](omsago-queue-scenario.ts) pairs the same server wrapper with
  [queue-provider-plugin](queue-provider-plugin/) to check that a queued task wakes its idle
  parent and updates native Todo before it finishes. Once the task is queued, the scenario opens
  a second location on the host. Its parent holds the same pending Todo and queues nothing, so
  the release adds no second wait. Only the queued parent may be told of the start, once, and
  take its one turn; the parent that held the slot and the other location's parent get no start
  and never name the task or its child. The plugin's `checks.ts` runs the backdated 30-minute
  wait and the admission checks for retries, stop and abort.
  The [reload scenario](omsago-reload-scenario.ts) holds OmO children in two directories on one
  host and checks that each reports exactly once to its own parent through a host-wide reload.
  The [planning scenario](omsago-planning-scenario.ts) also turns `default_mode.ultrawork` on and
  has Sisyphus follow the reviewer gate it is given, once per model family: the call that gate
  names must start Oracle. [review.ts](provider-plugin/review.ts) finds the gate by its
  heading and reads only the `task` argument that decides the child, not the rest of its wording.
  The [fallback scenario](omsago-fallback-scenario.ts) serves Anthropic's API itself, since the
  failure has to come through OpenCode's own provider code: one model breaks its stream after a 200,
  one answers a 402 that names a hard limit, others answer 500. OmO must run each model of the chain
  once, never the one that failed, also when the user picked it, when the session has no model of its
  own, or when a fallback model fails in a later turn. The scenario compares the effort each request
  asked for, since a session's record doesn't show one a hook set for a single prompt.
  [fallback-plugin](fallback-plugin/) ends a failing turn without OpenCode's retries.
- [Runtime skills](../skill-mcp.test.ts) run the [skill MCP scenario](skill-mcp-scenario.ts)
  against a fixture-owned MCP server. The configured skill and a base skill must reach it;
  an unlisted Markdown sibling must not, and a user rule must refuse another skill's server.
  OmO's `git-master` and `browser` must load from OmO's package despite OpenCode's own
  `browser` rule, and a rule for `report` must refuse the `Report` skill. A delegated
  explore subagent must load the host's file-less `OpenCode` skill, with base
  `skill://opencode`, and OmO's `browser` through the `skill` tool, get `OpenCode`, OmO's
  `git-master`, and a fixture skill through `load_skills`, reach the server through
  `skill_mcp` and as a host MCP in Code Mode, and stay denied `edit`, `lsp_rename`, OmO's
  `session_list`, and OpenCode's `automation_create`, whose prefixes two more servers share,
  also after a location reload.
- [MCP restart](../mcp-retained.test.ts) runs the
  [retained-listing scenario](mcp-retained-scenario.ts) with its
  [probe plugin](mcp-retained-plugin/). It shares [mcp-fixture.ts](mcp-fixture.ts) with the skill
  MCP scenario: the fake server, whose `initialize` a gate can hold, OmO's config, and explore's
  rules. After a restart OpenCode registers a server's saved tools while the server still holds
  its startup, and the probe reports it. Adding another server makes omsago list the tools again,
  so the scenario adds one before and one after the first server connects, and explore must keep
  the first server's `<server>_*` allow after each.
- [Read-only agents](../read-only-agents.test.ts) run the
  [scratch scenario](read-only-agents-scenario.ts) with `full_codemode` and, as on macOS, a
  symlinked `TMPDIR`. In each case an agent writes a scratch file, a project file and another temp
  file with Code Mode's `file(path)`, and the scenario checks the disk against what the script
  reported. Under a native rule that allows everything, Explore, Metis and a renamed Momus run through `task`, and
  Explore also on its own. Metis runs on its own without a user's rule and Momus under a native
  denial of every edit. Oracle runs through `task` with `edit: deny` in `omo.json`, and one more
  Explore under a parent session that asks about edits. Explore and an unrestricted Sisyphus also
  write to both spellings of the temp directory, `mktemp` directories, and a clone, a worktree and a
  symlink of the workspace kept in scratch, and remove a second worktree: only the last three refuse
  Explore. The first child is continued at the end and must keep the session rules it started with.
  The [scripted model](read-only-agents-plugin/) repeats a `task` call that OmO's prompt gate
  refused, since that gate holds a child for two seconds after its prompt. It ends its turn with the
  `execute` description it got, so the scenario sees who was told about the directory, never the
  wording.
- [Formatter coverage](../formatter.test.ts) uses the [edit scenario](formatter-scenario.ts)
  to distinguish a native formatter run from a no-op and an OmO hashline edit.
- [OmO config parity](../omo-files.test.ts) spawns [omo-config-scenario.ts](omo-config-scenario.ts)
  directly with JSON on stdin. It does not use the CLI harness. Each read carries OmO's
  `sisyphus_agent.tdd`, which the test takes as on when OmO leaves it unset, as OmO's task prompts
  do, and the permissions of its `agents`, with their `tools` turned into permissions as OmO does.
  It also returns the notices the installed OmO builds and its idle time, so a candidate whose
  notice headers change fails, and the hooks its factory returns when set up with a client that
  answers nothing, which a test compares with `omoReturnedHooks` in both directions. It also runs
  the installed `dispatchInternalPrompt` over a stand-in bridge that answers and counts each prompt,
  through the ordinary SDK and through `omoClient`: OmO must read a refusal as failed through the
  second and everything as dispatched through the first, and each send reaches the bridge once. The
  installed `checkAndInterruptStaleTasks` runs through both clients too, over a busy session that
  changed an hour ago and one that just did: only the first may end, and only through `omoClient`. It
  also returns the model-core frames OmO builds for `patch`, `edit`, `write` and `grep`, and for
  `apply_patch`, `read` and `grep`, which tests filter with `restrictOmoToolPrompt`.
  [omo-entry-scenario.ts](omo-entry-scenario.ts), run by the same test file, imports nothing but
  omsago's entry and then expects OmO loaded with omsago's changes.
- [OmO's tool hooks](../claude-hooks.test.ts) run without the CLI, through `runOmo` of
  [omo-location.ts](omo-location.ts): it loads OmO as omsago does, sets it up for directories of the
  workspace with a client that answers nothing but keeps the toasts, and calls the tool hooks OmO
  returns. OmO swallows uncaught errors, so `runOmo` reports a failure itself. The
  [hook scenario](claude-hooks-scenario.ts) writes the Claude Code settings, a Claude Code plugin
  and the login profile of its temporary home and runs the hooks with real shells: zsh where there
  is one, else bash. The profile counts how often a login shell starts, and gives an alias, two
  functions and a hashed path the names of programs and a builtin that exist without it. The
  directory it starts in picks a profile that prints, exits, clears `PATH`, sets a umask or exports
  a `DYLD_` variable or a function. A held hook waits at a named pipe while a second call of its
  session runs. The [notices scenario](omo-notices-scenario.ts), run by
  [omo-files.test.ts](../omo-files.test.ts), checks which skill folders OmO reports as errors and
  that a result which mentions invalid JSON comes back as it was.
- [OmO's host lookup](../omo-lookup.test.ts) runs the [lookup scenario](omo-lookup-scenario.ts)
  with [omo-lookup-plugin](omo-lookup-plugin/), which calls the installed OmO's own
  `getOpenCodeVersion` inside the CLI process. The scenario starts two hosts with another
  `opencode` first on `PATH`; the first also has an inherited `OPENCODE_BIN_PATH` naming a third.
  OmO must report the CLI under test for both, and the scenario's own `PATH` and
  `OPENCODE_BIN_PATH` must come out as they went in.

## Build a scenario

1. Call [runScenario](run-scenario.ts) with a fixture-relative script path. It runs a Bun child
   from the repo root, passes the temp workspace as `process.argv[2]`, and gives the child its own
   home (`HOME` and `OPENCODE_TEST_HOME`), XDG config/cache/data/state, temp and runtime caches.
   The tree sits under the real path of the system temp directory. The host names its default
   location by its working directory's real path and treats another spelling of that directory as a
   second location, so a workspace named through a symlinked `TMPDIR` (macOS `/var`) would load
   every plugin again, and OmO's single process-wide session client could list the other
   location's sessions.
2. Validate the workspace argument and write any scenario config under the supplied temp paths.
   Start [cliHost](cli-host.ts) with `await using`; pass the fixture plugin paths and settings
   the scenario needs. Use [scripted-provider.ts](scripted-provider.ts) for local
   `omsago-test/scripted` generation. Keep test turns offline and credential-free.
   `scriptedProvider` takes a one-parameter `Script`, or a `StreamScript` that also receives
   `response`: calling `response.begin()` streams the answer's first text part early, so the host
   records the step while the script waits.
3. Use `host.request` for JSON routes or `host.locationFetch` for the SDK. The host checks the
   installed platform CLI against its package version, binds to `127.0.0.1` on an ephemeral port,
   and adds a generated Basic auth credential and `location[directory]` to each request. Its child
   alone gets `OPENCODE_BIN_PATH` naming that executable, so OmO's lookup of its host's version
   reads the CLI under test, never an `opencode` on `PATH` or an inherited path. Startup waits for
   the configured local plugin paths to be active in `/api/plugin`. After location reload,
   call `host.waitForPlugins` with the paths expected in the new config. `host.at(directory)`
   scopes requests on the same host; include `location` in a session-create body for that directory.
4. Emit one JSON result on stdout and put diagnostics on stderr. The caller checks
   `expect(result.exitCode, result.stderr).toBe(0)` before comparing the parsed JSON.

## Canary release selection

The canaries follow every stable release published after the highest `qualified` entry, never
npm's dist-tags; the `latest` modes are gone. `candidate_versions` in
[compat-versions.sh](../../scripts/compat-versions.sh) reads the full version list with one
`npm view NAME versions --json` per attempt, also when the registry answers with a bare string
for a single version. It keeps the versions that match `stable`, so hyphenated prereleases and
development snapshots never run, and sorts them by their numbers rather than registry order. A
stable release with the same numbers as a qualified prerelease counts as newer. When more than
`candidate_cap` (6) remain, it keeps the oldest five and the newest.
`require_published` is the publication check of every `exact` run.

These helpers fail with distinct messages naming the package and exit statuses: 1 for invalid
input, 2 for a package that is not on the registry, 3 for a version that was never published,
and 4 when all three attempts fail, which takes under 90 s. Only absence from a list the registry
returned means a version was never published; a failed request never does. The scripts call them
inside their isolated environment, so the scratch npm cache and registry settings apply.

## Promoted legs and verdicts

A canary leg proves the configuration users get once a release is promoted. Every OmO leg, joint
leg and host `promoted` leg runs from a scratch copy of the checkout. After the copy's frozen install
and before any scenario, `promote_qualified` in [compat-versions.sh](../../scripts/compat-versions.sh)
adds each version the leg runs to the copied manifest's `qualified` list, a no-op for a listed one, so
the copied sources read it as listed with no source change. The real `package.json` and `bun.lock`
never change.

A candidate host, one the original manifest does not list, also gets `check_host_types` after its
install and before its scenarios. In its own scratch copy, never the scenario checkout, it installs
that host's published `@opencode/*` packages that `src` imports and the `effect` its `@opencode/plugin`
pins, then runs `tsc -p tsconfig.build.json` with a scratch `--outDir`, so `isolatedDeclarations` errors
count. `bun run typecheck` is no substitute: it covers tests and uses the repository's own `effect`.
Listed hosts skip it.

Each leg ends with one JSON verdict, printed as the last line on stdout. When
`OMSAGO_COMPAT_VERDICT` holds an absolute path, the leg also writes it there, outside the scratch tree
the script deletes. The script reads the variable before `env -i` and passes it to the isolated leg
as an argument. The leg writes the verdict from its `EXIT` trap once its versions are resolved, so
`candidates` and a failed resolution write none.

```text
{"schema":1,"canary":"joint","result":"fail","stage":"types","cause":"candidate","checks":[{"host":"2.4.4","omo":"5.1.92","qualified":true,"stage":"types","cause":"candidate","result":"fail"}]}
```

`canary` is `host`, `omo` or `joint`. Each check is one CLI and OmO pair the leg ran, and `qualified`
says whether the manifest the leg ran with lists both. A failed check names its stage and its cause,
and the leg reports the stage and cause of its first failed check:

- `install`: preparing the checkout or installing a package failed.
- `types`: the candidate host's packages reject the sources.
- `identity`: the runner could not establish which packages were installed and resolved.
- `scenario`: a scenario failed, or `tests/omo-files.test.ts` in an OmO leg.
- `notices`: a scenario retained a notice that neither its design nor the run's unlisted status
  explains.

The cause says whether the candidate or the infrastructure failed the check. It is `infrastructure`
when an install, or the registry read of the `types` check, still failed with a transient error
after its last attempt, and `candidate` for every other failure, so a `scenario`, `identity` or
`notices` failure is never infrastructure. A passing check and leg have a `null` stage and cause.
`retry_transient` in [compat-versions.sh](../../scripts/compat-versions.sh) runs every
`bun install` and `npm install` of the three runners and that registry read: at most 3 attempts,
the count of a registry listing, each killed after 100 s so a hanging connection is tried again.
The retries of all the commands of one leg share a single 300 s budget that starts when the script
sources the helper, and the `$(...)` that reads the `effect` pin sees the same clock. The first
attempt of every command always runs. A further one runs only while the budget leaves room for the
2 s or 4 s pause before it, and takes at most the time that is left. Once the budget is spent, each
later command gets exactly one attempt, and a transient failure then ends with the cause
`infrastructure`. A leg therefore spends at most 300 s on retries plus 100 s for each command after
the first: 600 s for a leg of four commands, the most one candidate has, against the 20 minutes of
every job. It prints every failed attempt to the log and retries only output it
recognizes as a network or registry error, such as npm's `ECONNRESET` or `E503` and bun's
`ConnectionClosed downloading` or `GET ... - 503`. An unmet peer, a version the registry lists but
cannot resolve, a `404`, a frozen lockfile that no longer matches and any output it does not name
fail on the first attempt. Their patterns, `candidate_error` and `transient_error`, are the messages
of npm 11 and bun 1.4.

The runners report the stage through a private exit status: 20 for identity, 21 for notices and
any other failure for scenario. `retry_transient` ends with 75 once its attempts or its time ran
out on transient errors, which the scripts translate into the cause `infrastructure`. The scripts
translate every private status and never forward it: a failed leg exits 1, and statuses 2 to 4
still come only from the version resolver. Each workflow job that runs legs appends the verdict to
its job summary, with the stage and cause in its header, and uploads it as a `verdict-*` artifact,
both also when the leg fails.

## Retained notices

A scenario that loads omsago's server entry passes `{ notices: "<name>" }` as the fourth argument of
`cliHost`. As that host stops, `cliHost` reads the notices the plugin retained through the `omsago`
RPC's `notices` method and writes one `omsago-compat-notices ` line of JSON to stderr: the scenario
name, the host's number in start order, and its notices, or an error marker when they could not be
read, never an empty list. [compat-notices.ts](compat-notices.ts) writes and parses these lines
(`compatNoticesSnapshots`). The receipts on stdout and the scenarios' own assertions don't change.

[omsg.test.ts](../omsg.test.ts) checks that every host of the pinned OmO's scenarios reported and
holds no `contract\n` drift notice, and that only the omsago scenario's duplicate host holds
`omo.no-hooks`. The three canary runners read the lines before they assert a
receipt, through `requireExplainedNotices`, and exit with status 21 when a scenario retained a
notice that neither its design nor the run explains. `qualification` explains itself on an unlisted
run, which `compatUnlisted` reads from the manifest of the checkout the run executes from, so a
promoted run that raises it fails. A runner lists the notices a scenario provokes on purpose: the
packaged scenario keeps `qualification` because it lists only `0.0.0-fixture` as qualified OmO, and
the mentions scenario keeps the `legacy request` drift because it sends malformed message bodies and
asserts their 400s. The OmO canary keeps `omo.no-hooks` for the omsago scenario's duplicate host
alone, by the name that host reports under, so the same notice on any other host still fails the
run. A host that could not report fails a run only when its scenario succeeded, so a
scenario that died early reports its own failure. The identity assertions run through
`compatIdentity`, which exits with status 20.

## Upstream host canary

The separate `host-compat.yml` workflow runs weekly every host in the manifest's `qualified` list
as a `listed` leg and each candidate as two legs, `unlisted` and `promoted`, one matrix job per leg.
On manual dispatch it runs a listed version as one `listed` leg and any other as the two candidate
legs. Every listed host keeps running: this is the only scheduled run of the cancellation probe.
The `versions` job builds the matrix and fails a dispatched version that was never published
before any install. Each leg runs `bash scripts/host-compat.sh MODE VERSION` in the same `env -i`
isolation as the other canaries, and the script rejects a mode that disagrees with the list.
`listed` and `unlisted` legs run from the workspace checkout, whose frozen install only refreshes
`node_modules`. The unlisted leg keeps the original-bytes image fallback covered on a real host,
and its verdict says it ran unqualified. A `promoted` leg runs `tests/fixtures/host-compat.ts` from a
scratch copy whose manifest lists the candidate, after the `types` check, so the candidate gets
the private image normalization of a listed host. No leg changes the plugin's locked dependencies
or triggers release.
To run the same probes without the script, install `@opencode/cli@<exact-version>` with `npm install --prefix`
in an independent temporary directory with `--ignore-scripts`, temporary HOME and cache. Run
`OMSAGO_HOST_PREFIX=<absolute-prefix> bun run tests/fixtures/host-compat.ts <exact-version>`.
Only the host prefix is forwarded into the isolated scenario environment. The runner checks a
missing child install cannot fall back to an ancestor and reports each validated child executable.
It also checks that the OmO its sources resolve is the exact `oh-my-opencode` the manifest pins.
The qualified list cannot say which of several listed versions ran, so a different one fails the
`identity` stage and never `notices`. The packed scenario compares the OmO it reports with the
installed plugin's own `oh-my-opencode` dependency, whatever the list it ran with says.

The packed server/API/TUI, mention and client bridge fixtures run on every leg. Only the hosts
the running checkout's manifest lists, including a promoted candidate, are qualified for private
normalized-image identity; other hosts must preserve legacy ID/MIME only
when the stored bytes match. The fixtures read the list through
[qualification.ts](../../src/qualification.ts), as the plugin does, and the packed scenario checks
that the installed `dist` finds it. The cancellation probe checks caller abandonment before and during native
work. It checks that aborting during a prerequisite prevents the following permission write or
prompt, without rolling back a permission write that already completed. It requires every
candidate to interrupt the native calls themselves when their signal aborts.
The client scenario covers what the bridge reads from a host's step records, such as when a
step starts and which model it names, so a release that moves them fails the canary before the
host pin changes. OpenCode 2.4.4 moved both to the provider's first content part.

## Upstream OmO canary

The separate [OmO compatibility workflow](../../.github/workflows/omo-compat.yml) checks every OmO
in the manifest's `qualified` list weekly and runs each candidate as its own `exact` job, or an
exact published `oh-my-opencode` version on manual dispatch. Its `resolve` job lists the
candidates, and the candidate job is skipped when there are none. The OpenCode CLI stays at the
repository's frozen pin. Every leg runs promoted, with one verdict check per OmO version. To run
the same check locally, optionally with `OMSAGO_COMPAT_VERDICT=/absolute/path.json`:

```sh
bash scripts/omo-compat.sh candidates
bash scripts/omo-compat.sh exact 5.1.84
bash scripts/omo-compat.sh listed
```

`candidates` prints one JSON array of versions on stdout, diagnostics on stderr, and installs
nothing. `exact` first checks the version against the version patterns and then that it was
published, so `exact 5.1.87` fails at once with exit status 3.

The runner installs each candidate separately, links it only into a disposable frozen checkout,
and rejects a resolution outside that exact install. `listed` reads the list from that checkout's
copied manifest and fails if any listed version fails. The CLI receipt comes from the scenario
child that checks delegation and background child completion with the real OmO factory and
scripted provider. Config parity runs against the same candidate. Neither workflow changes the
ordinary pinned test suite or triggers a release.

## Joint upstream canary

The [joint compatibility workflow](../../.github/workflows/joint-compat.yml) exercises
queued delegation, the planning workflow, the children Sisyphus may start, the test-first policy and
the reviewer gate with both candidate packages.
Its weekly run checks the listed pairs and runs each pair from
`bash scripts/joint-compat.sh candidates` as its own `exact` job: each new host with every
listed OmO, each new OmO with every listed host, and the newest new host with the newest new OmO.
The cap applies to each package before pairing. With no pair left, `candidates` prints
"No upstream drift" on stderr and `[]` on stdout, and the candidate job is skipped.
`bash scripts/joint-compat.sh listed` checks every listed host with every listed OmO. To rerun a
known pair, use `bash scripts/joint-compat.sh exact 2.4.5 5.1.96`. Each scenario reports the actual CLI
executable and the OmO entry resolved from the plugin source inside that CLI. Every leg runs
promoted, and a pair whose host the original manifest does not list gets the `types` check after
its install and before its scenarios.

## Canary legs in CI

The `qualified` job in [ci.yml](../../.github/workflows/ci.yml) reads the manifest at the change's
base with `git show BASE:package.json`, lists each side's `qualified` entries through
`qualified_versions` and `is_member` in
[compat-versions.sh](../../scripts/compat-versions.sh), and calls one leg per addition: the host
check for an added host, the OmO check for an added OmO, and the joint check for each pair an
addition creates with the other package's listed versions. A change that adds nothing skips the
three jobs, so no matrix is empty, and a failing leg fails CI, which keeps the release workflow
from publishing. The base is the pull request's base commit, or for a push its previous tip. A
manual run, a branch's first push and a push to another branch whose previous tip left the checkout
use the merge base with the default branch. A change with no earlier commit to compare with does
not fail the job: a push to the default branch whose previous tip is zeros or left the checkout (a
first push or a force push), and a push or manual run that has no merge base with
`origin/<default branch>`, log that and use an empty base. Every version the manifest lists then
counts as added and every matching leg runs, a superset of what changed and never nothing. A base
commit that exists but whose `package.json` or `qualified` list cannot be read still fails the job,
as does a pull request whose base is missing: an unknown base never reads as nothing added. A
manual run on the default branch compares HEAD with itself and adds nothing.

The legs take the same inputs through `workflow_call` as on dispatch. A called run reports its
caller's event name, so their job conditions and matrices follow the version inputs, never
`github.event_name`: a gate on the event name would skip every job of a called run, and a skipped
job reports success.

## Timeouts and cleanup

- `host.request` has a 60 s deadline, the CLI a 90 s deadline, and the scenario child a 100 s
  deadline. Set the test timeout explicitly and bound any SDK streams or waits you add.
- Each plugin activation wait has a 5 s deadline, including in-flight inventory requests.
- Close scenario-owned subscriptions and timers in `finally`. The host closes stdin, stops and
  awaits the CLI, cancels its stdout reader, and reports teardown on stderr. The runner kills
  and awaits a still-running scenario child and removes the temp tree in its outer `finally`.
