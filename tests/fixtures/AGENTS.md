# Shared OpenCode fixture harness

This harness runs compatibility scenarios against the installed OpenCode CLI.
Use the [root guide](../../AGENTS.md) for repository-wide checks.

## Scenario and fixture owners

- [Client tests](../client.test.ts) run the [bridge scenario](client-scenario.ts) and
  [todo restart scenario](client-todo-scenario.ts) with [client-plugin](client-plugin/).
  The [client-plugin guide](client-plugin/AGENTS.md) owns individual probes and their matching JSON changes.
- [Discovery tests](../discovery.test.ts) run the [discovery scenario](discovery-scenario.ts);
  [discovery-plugin](discovery-plugin/) wraps the server entry for command and skill discovery.
- [Domain tests](../domains.test.ts) run the [domain scenario](domain-scenario.ts) for native
  registration and legacy hooks with [domain-plugin](domain-plugin/), the host default.
  The [mentions scenario](domain-mentions-scenario.ts) uses
  [domain-mention-plugin](domain-mention-plugin/) to check file and agent mentions through SDK
  prompts and commands.
- [OmO integration](../omsg.test.ts) runs the [omsago scenario](omsago-scenario.ts), with
  [delegation](omsago-delegation.ts) and [lifecycle](omsago-lifecycle.ts) helpers.
  [omsago-plugin](omsago-plugin/) wraps the real server entry and records setup and cleanup;
  [provider-plugin](provider-plugin/) scripts the model responses for that scenario. Its
  `fixture-wait-reports` command waits until a parent holds reports from a given number of
  children, as the twin `call_omo_agent` probe needs.
  The [queue scenario](omsago-queue-scenario.ts) pairs the same server wrapper with
  [queue-provider-plugin](queue-provider-plugin/) to check that a queued task wakes its idle
  parent and updates native Todo before it finishes.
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
- [Formatter coverage](../formatter.test.ts) uses the [edit scenario](formatter-scenario.ts)
  to distinguish a native formatter run from a no-op and an OmO hashline edit.
- [OmO config parity](../omo-files.test.ts) spawns [omo-config-scenario.ts](omo-config-scenario.ts)
  directly with JSON on stdin. It does not use the CLI harness. It also returns the notices the
  installed OmO builds and its idle time, so a candidate whose notice headers change fails.

## Build a scenario

1. Call [runScenario](run-scenario.ts) with a fixture-relative script path. It runs a Bun child
   from the repo root, passes the temp workspace as `process.argv[2]`, and gives the child its own
   home (`HOME` and `OPENCODE_TEST_HOME`), XDG config/cache/data/state, temp and runtime caches.
2. Validate the workspace argument and write any scenario config under the supplied temp paths.
   Start [cliHost](cli-host.ts) with `await using`; pass the fixture plugin paths and settings
   the scenario needs. Use [scripted-provider.ts](scripted-provider.ts) for local
   `omsago-test/scripted` generation. Keep test turns offline and credential-free.
3. Use `host.request` for JSON routes or `host.locationFetch` for the SDK. The host checks the
   installed platform CLI against its package version, binds to `127.0.0.1` on an ephemeral port,
   and adds a generated Basic auth credential and `location[directory]` to each request. Startup waits
   for the configured local plugin paths to be active in `/api/plugin`. After location reload,
   call `host.waitForPlugins` with the paths expected in the new config.
4. Emit one JSON result on stdout and put diagnostics on stderr. The caller checks
   `expect(result.exitCode, result.stderr).toBe(0)` before comparing the parsed JSON.

## Upstream host canary

The separate `host-compat.yml` workflow runs every host in the manifest's `qualified` list plus the
public npm `latest` stable weekly, one matrix job per version, or one exact version on manual
dispatch. A `latest` that is already listed still runs: this is the only scheduled run of the
cancellation probe. It never changes the plugin's locked dependencies or triggers release.
To run the same probes locally, install `@opencode/cli@<exact-version>` with `npm install --prefix`
in an independent temporary directory with `--ignore-scripts`, temporary HOME and cache. Run
`OMSAGO_HOST_PREFIX=<absolute-prefix> bun run tests/fixtures/host-compat.ts <exact-version>`.
Only the host prefix is forwarded into the isolated scenario environment. The runner checks a
missing child install cannot fall back to an ancestor and reports each validated child executable.

The packed server/API/TUI and mention fixtures run on every candidate. Only the listed hosts are
qualified for private normalized-image identity; other hosts must preserve legacy ID/MIME only
when the stored bytes match. The fixtures read the list through
[qualification.ts](../../src/qualification.ts), as the plugin does, and the packed scenario checks
that the installed `dist` finds it. The cancellation probe checks caller abandonment before and during native
work. It checks that aborting during a prerequisite prevents the following permission write or
prompt, without rolling back a permission write that already completed. It verifies the known
ignored native signals on 2.4.1 and requires other candidates to interrupt the native calls
themselves before treating their signal support as qualified.

## Upstream OmO canary

The separate [OmO compatibility workflow](../../.github/workflows/omo-compat.yml) checks every OmO
in the manifest's `qualified` list and the public npm `latest` stable weekly, or an exact published
`oh-my-openagent` version on manual dispatch. The OpenCode CLI stays at the repository's frozen
pin. To run the same check locally:

```sh
bash scripts/omo-compat.sh exact 5.1.84
bash scripts/omo-compat.sh listed
```

The runner installs each candidate separately, links it only into a disposable frozen checkout,
and rejects a resolution outside that exact install. `listed` reads the list from that checkout's
copied manifest and fails if any listed version fails. The CLI receipt comes from the scenario
child that checks delegation and background child completion with the real OmO factory and
scripted provider. Config parity runs against the same candidate. Neither workflow changes the
ordinary pinned test suite or triggers a release.

## Joint upstream canary

The [joint compatibility workflow](../../.github/workflows/joint-compat.yml) exercises
queued delegation and managed planning with both candidate packages. Its weekly run skips
installation only when both npm stable tags are already in the manifest's `qualified` list.
`bash scripts/joint-compat.sh listed` checks every listed host with every listed OmO. To rerun a
known pair, use `bash scripts/joint-compat.sh exact 2.4.1 5.1.84`. Each scenario reports the actual CLI
executable and the OmO entry resolved from the plugin source inside that CLI.

## Timeouts and cleanup

- `host.request` has a 60 s deadline, the CLI a 90 s deadline, and the scenario child a 100 s
  deadline. Set the test timeout explicitly and bound any SDK streams or waits you add.
- Each plugin activation wait has a 5 s deadline, including in-flight inventory requests.
- Close scenario-owned subscriptions and timers in `finally`. The host closes stdin, stops and
  awaits the CLI, cancels its stdout reader, and reports teardown on stderr. The runner kills
  and awaits a still-running scenario child and removes the temp tree in its outer `finally`.
