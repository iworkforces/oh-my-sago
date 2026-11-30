import { Plugin } from "@opencode/plugin";
import { type HookName, omoPlugin } from "oh-my-openagent";
import { legacySkill } from "./client/discovery.js";
import { createClientBridge } from "./client/index.js";
import { readOmoConfig } from "./client/omo-files.js";
import { registerDomains } from "./domains/index.js";
import { warnOnce } from "./drift.js";
import { LegacyTool, ToastVariant } from "./enums.js";
import { routedLegacyHooks, unsupportedLegacyHooks } from "./hooks.js";
import { pluginID } from "./plugin-id.js";
import { warnUnqualified } from "./qualification.js";
import { registerSessions } from "./session/index.js";
import { subagentsRpc } from "./subagents.js";
import { publishNotices, retainNotice, retainedNotices, toastRpc } from "./toast.js";
import { registerUserDiscovery } from "./user-discovery.js";

const backgroundNotificationHook = "background-notification" satisfies HookName;

const plugin: Plugin.Plugin = Plugin.define({
  id: pluginID,
  async setup(context) {
    await using stack = new AsyncDisposableStack();
    const toasts = await context.rpc.register(toastRpc, { notices: retainedNotices });
    stack.defer(toasts.dispose);
    stack.defer(publishNotices(toasts.events));
    warnUnqualified(context.app.version);
    const bridge = createClientBridge(context, toasts.events);
    stack.defer(bridge.close);
    const discovery = await registerUserDiscovery(context);
    stack.defer(discovery.dispose);
    // OmO eagerly refreshes its description and memoizes runtime skills if all() returns a
    // promise during construction. Give it the host snapshot synchronously until setup ends.
    let setupSkills: ReturnType<typeof legacySkill>[] | undefined =
      discovery.skills.map(legacySkill);
    const all = () =>
      setupSkills ??
      bridge.input.client.app.skills({}, { throwOnError: true }).then(({ data }) => data);
    const omoInput = {
      ...bridge.input,
      skills: {
        all,
        get: async (name: string) => (await all()).find((skill) => skill.name === name),
        dirs: () => [],
      },
    };
    const hooks = await omoPlugin(omoInput, context.options);
    if (hooks.dispose !== undefined) stack.defer(hooks.dispose);
    const hookKeys = Object.keys(hooks);
    if (hookKeys.length === 0) {
      const message =
        "omsago: OmO did not start. Remove the extra oh-my-openagent or oh-my-opencode entry from your OpenCode plugins; omsago loads OmO itself.";
      if (retainNotice({ noticeID: "omo.no-hooks", message, variant: ToastVariant.Error }))
        console.warn(message);
    }
    const unrouted = hookKeys
      .filter((key) => !routedLegacyHooks.has(key) && !unsupportedLegacyHooks.has(key))
      .sort();
    if (unrouted.length > 0)
      warnOnce(
        `unrouted-hooks\n${unrouted.join("\n")}`,
        `omsago: OmO returned hooks this build does not route: ${unrouted.join(", ")}.`,
      );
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
      warnOnce(
        "hashline-edit",
        "omsago: OmO hashline_edit is unsupported on OpenCode v2. Keeping the host's native edit tool when available; set hashline_edit to false to stop this warning.",
      );
    // OmO read its config as it set up, once it had moved older config files into place.
    const omo = readOmoConfig(context.location.directory, process.env);
    const domains = await registerDomains(
      context,
      hashline ? { ...hooks, tool: tools } : hooks,
      config.data,
      bridge.observer,
    );
    stack.defer(domains.dispose);
    stack.defer(
      await registerSessions(
        context,
        hooks,
        bridge.sessionState,
        bridge.observer,
        domains.tuning,
        omo.disabledHooks,
      ),
    );
    await bridge.start(hooks, {
      notices: !omo.disabledHooks.has(backgroundNotificationHook),
      taskTtlMs: omo.taskTtlMs,
      agentTuning: domains.tuning,
    });
    setupSkills = undefined;
    const owned = stack.move();
    return () => owned.disposeAsync();
  },
});

export default plugin;
