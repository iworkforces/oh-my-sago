# Test surfaces

Choose the smallest surface that can observe the behavior you're changing.

## Direct session-message transformations

Use [session-messages.test.ts](session-messages.test.ts) when the regression is in the
conversion between native messages and legacy hook input or output. Construct the request and
invoke the transform directly. Assert what was edited or removed and what must survive, such as
native media, reasoning, tool results, attachments, or metadata.

## TUI setup and sidebar rendering

Use [tui.test.ts](tui.test.ts) for TUI plugin behavior. The fake host covers registration,
toast routing, and disposal. Use its OpenTUI `testRender` surface for sidebar rows and
navigation or client changes that affect what's rendered. Don't start the CLI for these cases.

## Postinstall and local files

Use [postinstall.test.ts](postinstall.test.ts) for installer behavior. Run the real script with
a temporary `HOME` so tests can inspect file contents, warnings, and exit status without
touching the user's config. For OmO config parsing or upstream parity, use
[omo-files.test.ts](omo-files.test.ts), which doesn't start the OpenCode CLI.

## Installed OpenCode integration

Use the real CLI when the contract depends on OpenCode dispatching commands or hooks, delivering
session events, persisting state across a restart, or running the real OmO plugin and tools.
Start at the [fixture harness guide](fixtures/AGENTS.md) for the test and scenario that own
the behavior. Keep host startup, timeouts, and cleanup rules in that guide.

Run a single surface from the repository root with `bun test tests/<name>.test.ts`.
