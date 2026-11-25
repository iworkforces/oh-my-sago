import { Plugin } from "@opencode/plugin";
import { type HookName, omoPlugin } from "oh-my-openagent";
import { createClientBridge } from "./client/index.js";
import { readOmoConfig } from "./client/omo-files.js";
import { registerDomains } from "./domains/index.js";
import { LegacyTool } from "./enums.js";
import { pluginID } from "./plugin-id.js";
import { registerSessions } from "./session/index.js";
import { subagentsRpc } from "./subagents.js";
import { toastRpc } from "./toast.js";
import { registerUserDiscovery } from "./user-discovery.js";

const backgroundNotificationHook = "background-notification" satisfies HookName;

const plugin: Plugin.Plugin = Plugin.define({
  id: pluginID,
  async setup(context) {
    await using stack = new AsyncDisposableStack();
    const toasts = await context.rpc.register(toastRpc, {});
    stack.defer(toasts.dispose);
    const bridge = createClientBridge(context, toasts.events);
    stack.defer(bridge.close);
    const discovery = await registerUserDiscovery(context);
    stack.defer(discovery.dispose);
    const hooks = await omoPlugin(bridge.input, context.options);
    if (hooks.dispose !== undefined) stack.defer(hooks.dispose);
    // OmO aborts its child sessions through the legacy client while it shuts down, so events stop
    // before its dispose and the transport closes only after it.
    stack.defer(bridge.stop);
    const watching = new AbortController();
    const subagents = await context.rpc.register(subagentsRpc, {
      list: async ({ sessionID }) => bridge.subagents(sessionID),
      watch: (input, { signal }) =>
        bridge.watchSubagents(input, AbortSignal.any([signal, watching.signal])),
    });
    stack.defer(async () => {
      watching.abort();
      await subagents.dispose();
    });
    const config = await bridge.input.client.config.get({ throwOnError: true });
    config.data.command = { ...discovery.commands, ...config.data.command };
    const { [LegacyTool.Edit]: edit, ...tools } = hooks.tool ?? {};
    // OmO's createHashlineEditTool uses filePath/edits and writes without host authorization.
    const hashline = edit !== undefined && "filePath" in edit.args && "edits" in edit.args;
    if (hashline)
      console.warn(
        "omsago: OmO hashline_edit is unsupported on OpenCode v2. Keeping the host's native edit tool when available; set hashline_edit to false to stop this warning.",
      );
    stack.defer(
      await registerDomains(
        context,
        hashline ? { ...hooks, tool: tools } : hooks,
        config.data,
        bridge.observer,
      ),
    );
    stack.defer(await registerSessions(context, hooks, bridge.sessionState, bridge.observer));
    // OmO read its config as it set up, once it had moved older config files into place.
    const omo = readOmoConfig(context.location.directory, process.env);
    await bridge.start(hooks, {
      notices: !omo.disabledHooks.has(backgroundNotificationHook),
      taskTtlMs: omo.taskTtlMs,
    });
    const owned = stack.move();
    return () => owned.disposeAsync();
  },
});

export default plugin;
