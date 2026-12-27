import { Plugin } from "@opencode/plugin";
import type { HookName } from "oh-my-opencode";
import { legacySkill } from "./client/discovery.js";
import { createClientBridge } from "./client/index.js";
import { readOmoConfig } from "./client/omo-files.js";
import { registerDomains } from "./domains/index.js";
import { registerTdd } from "./domains/tdd.js";
import { forgetWarning, warnOnce } from "./drift.js";
import { LegacyTool, ToastVariant } from "./enums.js";
import { driftedHookSet, routedLegacyHooks, unsupportedLegacyHooks } from "./hooks.js";
import { omoClient } from "./omo-client.js";
import { loadOmo, tmuxConfigHook } from "./omo-runtime.js";
import { pluginID } from "./plugin-id.js";
import { qualification, warnUnqualified } from "./qualification.js";
import { registerSessions } from "./session/index.js";
import { subagentsRpc } from "./subagents.js";
import {
  type CompatibilityNotice,
  type SetupPhase,
  claimedNotices,
  noHooksNotice,
  noticeTitles,
  publishNotices,
  retainNotice,
  toastHandlers,
  toastRpc,
  withdrawNotice,
} from "./toast.js";
import { registerUserDiscovery } from "./user-discovery.js";

const backgroundNotificationHook = "background-notification" satisfies HookName;
const tmuxPanesNotice = "omo.tmux-panes";
const tmuxPanesMessage =
  "omsago: Skipping automatic tmux panes because the bridge cannot serve `opencode attach`. Tasks still report to the parent session. Set tmux.enabled to false in OmO's config to silence this warning.";

// OpenCode imports an update while the running version still serves, then closes that version and
// sets the update up. OmO is the slowest part to load, so it loads here rather than in `setup`.
// Until the update has registered OmO's agents, OpenCode refuses the file access of any script one
// of them is running.
const omoPlugin = await loadOmo();

const plugin: Plugin.Plugin = Plugin.define({
  id: pluginID,
  async setup(context) {
    await using stack = new AsyncDisposableStack();
    // This location's claims on the notices of causes it meets. The key stays in this process.
    const claim = context.location.directory;
    // What `status` reports: the unrouted hooks of this location's last successful setup.
    let reported: readonly string[] = [];
    // How far this registration's own setup has come, for `inspect`. It stays in this closure, not
    // in a store shared across reloads, so a reloaded location answers with its successor's phase.
    let phase: SetupPhase = "starting";
    const toasts = await context.rpc.register(
      toastRpc,
      toastHandlers(() => ({ ...qualification(context.app.version), unrouted: reported, phase })),
    );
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
    // Whether OmO's config turned its tmux panes on. OmO attaches each pane to the server it was
    // given, here a listener that serves nothing, and skips checking that address once tmux is on, so
    // it gets its tmux config back with the pane manager off.
    let panes = false;
    const omoInput = {
      ...bridge.input,
      // OmO's idle dispatcher takes a resolved send for sent, so a refused prompt must reject.
      client: omoClient(bridge.input.client),
      skills: {
        all,
        get: async (name: string) => (await all()).find((skill) => skill.name === name),
        dirs: () => [],
      },
      [tmuxConfigHook]: <Config extends { readonly enabled: boolean }>(tmux: Config): Config => {
        panes ||= tmux.enabled;
        return { ...tmux, enabled: false };
      },
    };
    const hooks = await omoPlugin(omoInput, context.options);
    if (hooks.dispose !== undefined) stack.defer(hooks.dispose);
    const hookKeys = Object.keys(hooks);
    const met = new Set<string>();
    if (hookKeys.length === 0) {
      const message =
        "omsago: OmO did not start. Remove any separate oh-my-opencode or oh-my-openagent entry from your OpenCode plugins; omsago loads OmO itself.";
      const notice: CompatibilityNotice = {
        noticeID: noHooksNotice,
        message,
        variant: ToastVariant.Error,
        kind: "no-hooks",
        title: noticeTitles["no-hooks"],
      };
      if (retainNotice(notice, claim)) console.warn(message);
      met.add(noHooksNotice);
    }
    const unrouted = hookKeys
      .filter((key) => !routedLegacyHooks.has(key) && !unsupportedLegacyHooks.has(key))
      .sort();
    if (unrouted.length > 0) {
      const noticeID = `unrouted-hooks\n${unrouted.join("\n")}`;
      warnOnce(
        "unrouted-hooks",
        noticeID,
        `omsago: OmO returned hooks this build does not route: ${unrouted.join(", ")}.`,
        undefined,
        { claim },
      );
      met.add(noticeID);
    }
    if (panes) {
      // The bridge's listener doesn't meet OmO's attach contract. Keep the v1 notice kinds.
      warnOnce("drift", tmuxPanesNotice, tmuxPanesMessage, undefined, { claim });
      met.add(tmuxPanesNotice);
    }
    driftedHookSet(hookKeys);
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
      omo.editDenials,
    );
    stack.defer(domains.dispose);
    if (omo.tdd) stack.defer(await registerTdd(context, config.data.agent));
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
    // Only a successful setup reports its hooks and its phase, and releases this location's claims
    // on the causes it no longer meets. A notice goes once no location claims it, and its cause can
    // then raise it again.
    reported = unrouted;
    phase = hookKeys.length === 0 ? "no-hooks" : "started";
    for (const noticeID of claimedNotices(claim))
      if (!met.has(noticeID) && withdrawNotice(noticeID, claim)) forgetWarning(noticeID);
    const owned = stack.move();
    return () => owned.disposeAsync();
  },
});

export default plugin;
