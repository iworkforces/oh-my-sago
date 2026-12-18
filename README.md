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

[OpenCode](https://github.com/anomalyco/opencode) installs the package from npm; no global install is needed. If npm v12+ reports that it blocked
the `omsago` postinstall script, you can leave it blocked: it only created an empty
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

---

Made with love from Saigon!

---

The bridge is MIT-licensed. `oh-my-openagent` remains a separate dependency under
its [Sustainable Use License](https://github.com/code-yeongyu/oh-my-openagent/blob/dev/LICENSE.md);
this repository's license does not relicense upstream code.
