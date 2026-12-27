import type { Hooks } from "@opencode-ai/plugin";
import type { Config } from "@opencode-ai/sdk";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { permissionEffects } from "../enums.js";
import { forSession } from "../client/toast-session.js";
import { LegacyHook, NativePermissionHook, NativeShellHook } from "../hooks.js";
import { type AgentTuning, registerAgents } from "./agents.js";
import { registerCodeMode } from "./code-mode.js";
import { registerCommands } from "./commands.js";
import { registerDelegation } from "./delegation.js";
import { registerMcp } from "./mcp.js";
import { legacyAction } from "./permissions.js";
import { registerScratch } from "./scratch.js";
import { type LegacyObserver, prepareTools, registerTools } from "./tools.js";
import { errorMessage } from "./value.js";

const effect = z.enum(permissionEffects);
const environment = z.record(z.string(), z.string());

/** Runs a legacy hook that may only refine a native outcome; `false` keeps the native one. */
async function contained(
  hook: typeof LegacyHook.ShellEnv | typeof LegacyHook.PermissionAsk,
  run: () => Promise<void>,
): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (error) {
    console.warn(`omsago: Keeping the native outcome after ${hook} failed`, {
      reason: errorMessage(error),
    });
    return false;
  }
}

export async function registerDomains(
  context: Plugin.Context,
  hooks: Hooks,
  config: Config,
  observer: LegacyObserver,
  editDenials?: ReadonlySet<string>,
): Promise<{ readonly dispose: () => Promise<void>; readonly tuning: AgentTuning }> {
  await using scope = new AsyncDisposableStack();
  await hooks.config?.(config);
  const agents = await registerAgents(context, config, Object.keys(hooks.tool ?? {}), editDenials);
  scope.defer(agents.dispose);
  scope.defer((await registerCommands(context, hooks, config, observer)).dispose);
  scope.defer((await registerMcp(context, config)).dispose);
  scope.defer(
    await registerTools(context, hooks, await prepareTools(context, hooks, observer), observer),
  );
  scope.defer(await registerCodeMode(context));
  scope.defer(await registerScratch(context));
  scope.defer(
    (
      await context.shell.hook(NativeShellHook.CreateBefore, async (event) => {
        const output = {
          env: Object.fromEntries(
            Object.entries(event.env).flatMap(([key, value]) =>
              value === undefined ? [] : [[key, value]],
            ),
          ),
        };
        const shellEnv = hooks[LegacyHook.ShellEnv];
        if (
          shellEnv !== undefined &&
          !(await contained(LegacyHook.ShellEnv, () => shellEnv({ cwd: event.cwd }, output)))
        )
          return;
        const env = environment.safeParse(output.env);
        if (env.success) event.env = env.data;
        else console.warn("omsago: Ignoring a shell.env result whose values are not all strings");
      })
    ).dispose,
  );
  scope.defer(
    (
      await context.permission.hook(NativePermissionHook.Evaluate, async (event) => {
        const output = { status: event.effect };
        const ask = hooks[LegacyHook.PermissionAsk];
        if (ask === undefined) return;
        const asked = await contained(LegacyHook.PermissionAsk, () =>
          forSession(event.sessionID, () =>
            ask(
              {
                id: event.source?.id ?? crypto.randomUUID(),
                type: legacyAction(event.action),
                sessionID: event.sessionID,
                messageID: event.source?.messageID ?? "",
                ...(event.source === undefined ? {} : { callID: event.source.id }),
                pattern: [...event.resources],
                title: event.action,
                metadata: event.metadata ?? {},
                time: { created: Date.now() },
              },
              output,
            ),
          ),
        );
        if (!asked) return;
        const status = effect.safeParse(output.status);
        if (status.success) event.effect = status.data;
        else
          console.warn("omsago: Ignoring an invalid permission.ask status", {
            status: output.status,
          });
      })
    ).dispose,
  );
  scope.defer(await registerDelegation(context, config.agent));
  const owned = scope.move();
  return { dispose: () => owned.disposeAsync(), tuning: agents.tuning };
}
