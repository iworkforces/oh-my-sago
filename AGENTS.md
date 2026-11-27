# Project knowledge base

**Generated:** 2026-11-23 · **Source commit:** `419d431` · **Branch:** `develop`

## Overview

`omsago` is a TypeScript ESM plugin for OpenCode v2. It runs the upstream Oh My OpenAgent
runtime through legacy client and hook adapters, and provides a separate native TUI plugin.

## Structure

```text
src/
├── index.ts           # OpenCode server plugin composition
├── tui.ts             # Separate TUI plugin entry
├── client/            # Legacy client transport and events
├── domains/           # Config-driven registrations and native hook adapters
└── session/           # Prompt, history, and generation hook adapters
tests/
└── fixtures/          # Real OpenCode CLI harness and fixture plugins
scripts/postinstall.mjs
lint/oxlint-plugin/
```

## Where to look

| Task                                                        | Start here                                                                                         |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Change plugin setup, shared RPC, or TUI wiring              | [Source guide](src/AGENTS.md)                                                                      |
| Adapt a legacy SDK request, event, or session response      | [Client guide](src/client/AGENTS.md)                                                               |
| Adapt agent, command, permission, MCP, or tool registration | [Domains guide](src/domains/AGENTS.md)                                                             |
| Change prompt, model switching, or history transformations  | [Session guide](src/session/AGENTS.md)                                                             |
| Choose the test surface for a change                        | [Test guide](tests/AGENTS.md)                                                                      |
| Change the real OpenCode CLI harness or a scenario          | [Fixture harness guide](tests/fixtures/AGENTS.md)                                                  |
| Change install defaults                                     | [Installer](scripts/postinstall.mjs), [isolated install tests](tests/postinstall.test.ts)          |
| Change published entry points or checks                     | [Manifest](package.json), [CI](.github/workflows/ci.yml), [release](.github/workflows/release.yml) |

## Code map

| Symbol               | Type           | Location                                                         | Role                                                       |
| -------------------- | -------------- | ---------------------------------------------------------------- | ---------------------------------------------------------- |
| `plugin`             | Default export | [src/index.ts](src/index.ts)                                     | Server entry for `omsago` and `omsago/server`              |
| `plugin`             | Default export | [src/tui.ts](src/tui.ts)                                         | Entry for `omsago/tui`                                     |
| `createClientBridge` | Function       | [src/client/index.ts](src/client/index.ts)                       | Supplies the legacy plugin input                           |
| `registerDomains`    | Function       | [src/domains/index.ts](src/domains/index.ts)                     | Registers config-derived domains and tool/permission hooks |
| `registerSessions`   | Function       | [src/session/index.ts](src/session/index.ts)                     | Registers session hook adapters                            |
| `runScenario`        | Function       | [tests/fixtures/run-scenario.ts](tests/fixtures/run-scenario.ts) | Runs a scenario in an isolated child process               |

The map uses ast-grep, codebase-memory call edges, and source checks. TypeScript LSP reference
counts were unavailable; graph call edges are not equivalent to LSP references.

## Conventions

- Use `.js` specifiers in relative TypeScript imports. The build emits only `src` and its
  declarations into `dist`; the no-emit typecheck also includes tests.
- Keep Effect as a host-provided peer; do not bundle a second runtime. Check the manifest
  rather than the README when updating pins or the package export map.
- Qualify an OpenCode or OmO version by editing the manifest's `qualified` list. Read it at
  runtime through [qualification.ts](src/qualification.ts), never by importing `package.json`
  into `src`: `rootDir` rejects that at build time.
- Use named exports except where the lint config permits defaults, including plugin entries.
- [Type-aware Oxlint](.oxlintrc.json) denies warnings. The [local plugin](lint/oxlint-plugin/index.js)
  requires reasons for applicable suppression directives and rejects em dashes in production
  string, template, and JSX text. A reason does not permit a banned TypeScript directive.
- Oxfmt uses 100 columns, two spaces, double quotes, and semicolons.

## Commands

From the repository root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun test
bun run build
bun run format:check
```

## Notes

- The CI matrix runs typecheck, lint, test, and build independently; format checking is a
  separate local command. The workflows read the Bun version from `packageManager` in `package.json`.
- Installation can create `~/.omsago/omsago.json`; postinstall seeds a missing file and
  never overwrites an existing one. Test install behavior through the redirected-home test.
- Release checks out the tested SHA after successful push CI on `main`. It skips npm publication
  for an already-published version and still checks for a missing tag or GitHub release.
