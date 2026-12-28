import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { loadOmo } from "../../src/omo-runtime.js";

export interface Toast {
  readonly title: string;
  readonly message: string;
}

/** The installed OmO set up for one directory, its two tool hooks called as OpenCode v1 did. */
export interface OmoLocation {
  readonly directory: string;
  /** What OmO's hooks say to refuse a call, or null when they let it run. */
  readonly before: (tool: string) => Promise<string | null>;
  /** The output of a call's result once OmO's hooks are done with it. */
  readonly after: (tool: string, output?: string) => Promise<string>;
}

type OmoHook = (...input: readonly object[]) => Promise<void>;
const isHook = (value: unknown): value is OmoHook => typeof value === "function";
const toastRequest = z.object({ body: z.object({ title: z.string(), message: z.string() }) });

/**
 * Loads the installed OmO as omsago does, lets `work` open directories of the scenario's workspace
 * with it, and prints what `work` returns. OmO keeps uncaught errors to itself, so a failure is
 * reported here, and only its own disposers end its timers.
 */
export async function runOmo(
  work: (omo: {
    readonly open: (name: string) => Promise<OmoLocation>;
    readonly toasts: readonly Toast[];
    readonly home: string;
  }) => Promise<unknown>,
): Promise<void> {
  const workspace = process.argv[2];
  const home = process.env["HOME"];
  assert.ok(workspace !== undefined && home !== undefined);
  // OmO also reads the Claude Code settings of the directory the process runs in.
  process.chdir(workspace);
  const toasts: Toast[] = [];
  /** A client that answers nothing, whatever OmO asks it, and keeps the toasts it asks for. */
  const client = (path: readonly string[] = []): object =>
    new Proxy(() => undefined, {
      get: (_target, key) => (key === "then" ? undefined : client([...path, String(key)])),
      apply: async (_target, _this, input: readonly unknown[]) => {
        if (path.join(".") === "tui.showToast") toasts.push(toastRequest.parse(input[0]).body);
        return { data: undefined };
      },
    });
  await using stack = new AsyncDisposableStack();
  let calls = 0;
  const open = async (name: string): Promise<OmoLocation> => {
    const directory = join(workspace, name);
    await mkdir(directory);
    const returned: unknown = await Reflect.apply(await loadOmo(), undefined, [
      {
        client: client(),
        project: {},
        directory,
        worktree: directory,
        serverUrl: new URL("http://127.0.0.1:1"),
        $: client(),
        skills: { all: () => [], get: async () => undefined, dirs: () => [] },
      },
      {},
    ]);
    const hooks = z.record(z.string(), z.unknown()).parse(returned);
    const hook = (key: string): OmoHook => {
      const found = hooks[key];
      assert.ok(isHook(found), key);
      return found;
    };
    stack.defer(hook("dispose"));
    // OmO reads the hooks of Claude Code plugins as it completes OpenCode's config.
    await hook("config")({});
    const input = (tool: string) => ({
      tool,
      sessionID: "ses_omo",
      callID: `call_${(calls += 1)}`,
    });
    return {
      directory,
      before: async (tool) => {
        try {
          await hook("tool.execute.before")(input(tool), { args: { text: "input" } });
          return null;
        } catch (error) {
          assert.ok(error instanceof Error);
          return error.message;
        }
      },
      after: async (tool, output = "done") => {
        const result = { title: tool, output, metadata: {} };
        await hook("tool.execute.after")({ ...input(tool), args: {} }, result);
        return result.output;
      },
    };
  };
  try {
    console.log(JSON.stringify(await work({ open, toasts, home })));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
