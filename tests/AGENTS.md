# Test surfaces

Choose the smallest surface that can observe the behavior you're changing.

## Direct session-message transformations

Use [session-messages.test.ts](session-messages.test.ts) when the regression is in the
conversion between native messages and legacy hook input or output. Construct the request and
invoke the transform directly. Assert what was edited or removed and what must survive, such as
native media, reasoning, tool results, attachments, or metadata.

## Session request hooks

Use [session-requests.test.ts](session-requests.test.ts) for what one request's hooks share, such as
how often they read the history, which message each legacy hook gets and which options a request
still has once all of them ran. It registers the real session hooks on a small fake host and calls
them in the host's order.

## Hooks of the installed OmO

Use [claude-hooks.test.ts](claude-hooks.test.ts) for how OmO runs the command hooks of Claude Code's
settings and plugins, and [omo-files.test.ts](omo-files.test.ts) for what its other hooks report to
the user or the model. Both call the hooks of the installed OmO as omsago loads it, without the CLI.

## TUI setup and sidebar rendering

Use [tui.test.ts](tui.test.ts) for TUI plugin behavior. The fake host covers registration,
toast routing, and disposal. Use its OpenTUI `testRender` surface for sidebar rows and
navigation or client changes that affect what's rendered. Don't start the CLI for these cases.

## Package installation and local files

Use the [packed consumer check](fixtures/qualify-consumer.sh) for npm installation behavior.
It installs the tarball with a temporary `HOME` and checks that omsago ships no install
lifecycle scripts. For OmO config parsing or upstream parity, use
[omo-files.test.ts](omo-files.test.ts), which doesn't start the OpenCode CLI.

## Installed OpenCode integration

Use the real CLI when the contract depends on OpenCode dispatching commands or hooks, delivering
session events, persisting state across a restart, or running the real OmO plugin and tools.
Start at the [fixture harness guide](fixtures/AGENTS.md) for the test and scenario that own
the behavior. Keep host startup, timeouts, and cleanup rules in that guide.

Run a single surface from the repository root with `bun test tests/<name>.test.ts`.
