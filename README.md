# oh-my-sago

[![GitHub release](https://img.shields.io/github/v/release/iworkforces/oh-my-sago?label=GitHub%20release)](https://github.com/iworkforces/oh-my-sago/releases/latest)
[![npm version](https://img.shields.io/npm/v/omsago?label=npm)](https://www.npmjs.com/package/omsago)

`oh-my-sago` (`omsago`) is an [OpenCode](https://github.com/anomalyco/opencode) plugin that runs
`oh-my-opencode`, also known as [Oh My OpenAgent](https://github.com/code-yeongyu/oh-my-openagent)
(OmO). It reuses OmO's agents, prompts, tools, hooks, and managers.

## Installation

Choose **one** entry for `plugins` in `opencode.json` or `opencode.jsonc`. To track the latest
release:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["omsago@latest"]
}
```

To pin a specific release instead:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["omsago@1.1.182"]
}
```

OpenCode installs the package from npm. No global install is needed, and omsago has no install
hooks. Don't add `oh-my-opencode` or `oh-my-openagent` alongside omsago: it starts OmO itself.
OpenCode reloads configuration automatically. To force a reload, run `/reload` in the TUI or
`opencode reload` from a shell.

Open **Inspect omsago compatibility** in the TUI command palette to see the running server's
omsago, OpenCode and OmO versions. If you installed omsago globally, `omsago --version` reports
the version of that executable, which can differ from the plugin OpenCode loaded.

## OmO configuration

OmO manages its own configuration and migrations. In `.omo/omo.json` or `.omo/omo.jsonc`, put
OpenCode engine settings under the literal `[opencode]` key. For example:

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

omsago leaves out an agent option that the model's API refuses, because one such option fails the
whole request. For example, GPT and Claude models take no `temperature` while they reason, and
Claude 4.7 and later takes no `budgetTokens` to think with. On OpenAI's and xAI's APIs, a
`reasoningEffort` that the model doesn't offer is lowered to the closest one it does, so `gpt-5.1` runs
at `high` instead of `xhigh`. If your config gives a GPT or Claude model an ID that doesn't say which
model it is, such as an Azure deployment, a proxy's alias or the ARN of a Bedrock inference profile,
put the model's name and version in its key or `name`, for example `Claude Opus 4.8`. omsago can't
recognize it otherwise.

OmO also runs the command hooks of your Claude Code settings and plugins, with the environment your
login shell sets up. omsago reads that environment once per directory, so an edit of your shell
profile, or of a file it reads, reaches the hooks within 10 minutes. A hook's `args` and `timeout`
work as in Claude Code. A hook that uses functions or aliases of your profile, or sources a script,
starts a login shell each time and gets at least 30 seconds. So does every hook if your profile sets
shell options, a umask or a `DYLD_` variable.

OmO ends a background task whose agent has shown no activity for 45 minutes and tells the session
that started it. Waiting counts as no activity, be it for a script or command the agent left running,
for its own subagents or for your answer to a permission request. Time your computer spends asleep
doesn't count. By default OmO removes the agent's session 10 minutes later or more, which stops what
it left running. If your tasks need longer, raise `background_task.staleTimeoutMs`, in milliseconds.

If you turn on OmO's `runtime_fallback`, a turn whose provider fails moves to the next model in the
`fallback_models` of its agent or category. It keeps the session's effort if that model offers it,
unless the agent or category sets one, which OmO can then ask for instead. OmO 5.1.206 ignores an
effort set on the entry itself. OpenCode first retries the request itself, so the move can take a
minute and a half, or up to an hour while the provider's host can't be reached. OmO doesn't wait for
that when the provider says it is overloaded or limits your rate. A refused request or sign-in, such
as a 400 or a 401, stays on its model unless its message is one OmO knows, such as `model not
supported`.

## Compatibility

**Compaction.** On OpenCode 2.6.4, omsago routes `experimental.session.compacting` so OmO can
change the compaction prompt or add context. There is no equivalent for OmO's
`experimental.compaction.autocontinue` hook. The bridge can't make a session resume automatically
after compaction. This known exclusion doesn't appear under **Unrouted hooks**, which lists
unexpected hooks. An empty list and qualified versions don't imply full feature parity.

**Missing agents.** If **Setup** says **Started without OmO hooks**, check for legacy `plugin` arrays,
including in `.opencode/opencode.json`. OmO 5.1.184 scans these separately from OpenCode v2's
`plugins`. Two distinct matching entries (for example, `oh-my-opencode` and `oh-my-openagent`)
make OmO return no hooks even though the adapter is active. Remove the old OmO entries and keep
omsago in `plugins`. OmO caches the scan by directory, so reloading the same directory can retain
the error. Start a fresh host process (`opencode service restart` for the background service),
then reopen **Inspect omsago compatibility** in the affected workspace. Check that **Setup** says
**Started** and the OmO agents are available.

**tmux.** The bridge handles SDK requests in process. Its fallback listener returns 404, so
`opencode attach` can't use it. With OmO 5.1.184, omsago skips automatic pane creation and
replacement. Background tasks still report back to the parent session. If you enable tmux,
omsago shows one warning. Set `tmux.enabled` to `false` in OmO's config to silence it.

---

Made with love from Saigon!

---

The bridge is MIT-licensed. `oh-my-openagent` remains a separate dependency under
its [Sustainable Use License](https://github.com/code-yeongyu/oh-my-openagent/blob/dev/LICENSE.md);
this repository's license does not relicense upstream code.
