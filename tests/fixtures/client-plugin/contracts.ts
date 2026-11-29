import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { SessionInfo } from "@opencode/client";
import { z } from "zod";
import {
  ContentKind,
  ErrorName,
  LegacyAction,
  LegacyEventType,
  NativeAction,
  PermissionEffect,
  SessionStatusKind,
  ToastVariant,
} from "../../../src/enums.js";
import { createClientBridge } from "../../../src/client/index.js";
import type { LegacyEvent } from "../../../src/client/events.js";
import { permission as permissionRule } from "../../../src/client/requests.js";
import { EventLog } from "./events.js";
import { verifySelectiveHistory } from "./history.js";

const notFoundBody = z.strictObject({
  name: z.literal(ErrorName.NotFound),
  data: z.strictObject({ message: z.string() }),
});

export const fixtureToast = {
  title: "fixture title",
  message: "fixture toast",
  variant: ToastVariant.Warning,
  duration: 1234,
} as const;

const legacyPermissions = z.object({ permission: z.array(permissionRule) });

/** The real host stores native rules, but OmO reads them from routes and lifecycle events. */
async function verifyPermissions(context: Plugin.Context): Promise<"passed"> {
  const bridge = createClientBridge(context, { emit: () => Promise.resolve() }, { successorMs: 0 });
  const client = bridge.input.client;
  const eventLog = new EventLog();
  const original = [
    { permission: LegacyAction.Bash, pattern: "git status", action: PermissionEffect.Ask },
    { permission: LegacyAction.Task, pattern: "*", action: PermissionEffect.Deny },
    { permission: LegacyAction.Bash, pattern: "*", action: PermissionEffect.Allow },
  ];
  try {
    await bridge.start(eventLog.sink, { notices: false });
    const body = { title: "client session permission parity", permission: original };
    const created = await client.session.create({ body });
    assert.ok(created.data, JSON.stringify(created.error));
    const id = created.data.id;
    const path = { id };
    assert.deepEqual(legacyPermissions.parse(created.data).permission, original);
    const creation = (
      event: LegacyEvent,
    ): event is Extract<LegacyEvent, { type: typeof LegacyEventType.SessionCreated }> =>
      event.type === LegacyEventType.SessionCreated && event.properties.info.id === id;
    await eventLog.until(creation, "session.created with projected permissions");
    assert.deepEqual(
      legacyPermissions.parse(eventLog.since(0).find(creation)?.properties.info).permission,
      original,
    );
    assert.deepEqual(
      legacyPermissions.parse((await client.session.get({ path })).data).permission,
      original,
    );
    assert.deepEqual(
      legacyPermissions.parse(
        (await client.session.list()).data?.find((session) => session.id === id),
      ).permission,
      original,
    );
    const { permissions: stored } = await context.session.get({ sessionID: id });
    const mark = eventLog.mark();
    await context.session.update({
      sessionID: id,
      permissions: [
        ...(stored ?? []),
        { action: NativeAction.GenerateVideo, resource: "*", effect: PermissionEffect.Deny },
      ],
    });
    const changed = (
      event: LegacyEvent,
    ): event is Extract<LegacyEvent, { type: typeof LegacyEventType.SessionUpdated }> =>
      event.type === LegacyEventType.SessionUpdated && event.properties.info.id === id;
    await eventLog.until(changed, "session.updated after native permissions", mark);
    const updated = [
      ...original,
      {
        permission: LegacyAction.ExperimentalVideoGenerate,
        pattern: "*",
        action: PermissionEffect.Deny,
      },
    ];
    assert.deepEqual(
      legacyPermissions.parse(eventLog.since(mark).find(changed)?.properties.info).permission,
      updated,
    );
    const patch = [
      ...updated,
      { permission: "read", pattern: ".env*", action: PermissionEffect.Deny },
    ];
    const update = { ...body, permission: patch };
    const patched = await client.session.update({ path, body: update });
    assert.deepEqual(legacyPermissions.parse(patched.data).permission, patch);
    const setTool = async (enabled: boolean) => {
      const result = await client.session.promptAsync({
        path,
        body: {
          noReply: true,
          parts: [{ type: ContentKind.Text, text: "client permission toggle" }],
          tools: { bash: enabled },
        },
      });
      assert.equal(result.response.status, 204, JSON.stringify(result.error));
      return legacyPermissions.parse((await client.session.get({ path })).data).permission;
    };
    const denied = await setTool(false);
    const unchanged = patch.filter(
      ({ permission, pattern }) => permission !== "bash" || pattern !== "*",
    );
    assert.deepEqual(
      denied.filter(({ permission, pattern }) => permission !== "bash" || pattern !== "*"),
      unchanged,
    );
    assert.deepEqual(
      denied.filter(({ permission, pattern }) => permission === "bash" && pattern === "*"),
      [{ permission: "bash", pattern: "*", action: PermissionEffect.Deny }],
    );
    assert.deepEqual(await setTool(false), denied);
    const allowed = await setTool(true);
    assert.deepEqual(
      allowed,
      denied.map((rule) =>
        rule.permission === "bash" && rule.pattern === "*"
          ? { ...rule, action: PermissionEffect.Allow }
          : rule,
      ),
    );
    return "passed";
  } finally {
    await bridge.close();
  }
}

export async function verifyClient(fixture: {
  readonly context: Plugin.Context;
  readonly bridge: ReturnType<typeof createClientBridge>;
  readonly session: SessionInfo;
}): Promise<Readonly<Record<string, "passed">>> {
  const directory = fixture.context.location.directory;
  {
    const { input } = fixture.bridge;
    const [project, config, providers, agents, skills] = await Promise.all([
      input.client.project.current(),
      input.client.config.get(),
      input.client.provider.list(),
      input.client.app.agents(),
      input.client.app.skills(),
    ]);
    assert.equal(project.data?.id, fixture.context.location.project.id);
    assert.equal(project.data.worktree, fixture.context.location.project.directory);
    assert.ok(config.data?.agent?.["build"] !== undefined);
    assert.ok(providers.data?.connected.includes("omsago-test") === true);
    assert.equal(
      providers.data.all.find((provider) => provider.id === "omsago-test")?.models["scripted"]
        ?.tool_call,
      true,
    );
    assert.ok(agents.data?.some((agent) => agent.name === "build") === true);
    assert.equal(skills.response.status, 200);
    assert.deepEqual(
      skills.data,
      (await fixture.context.skill.list()).data.map((skill) => ({
        name: skill.name,
        description: skill.description ?? "",
        // OmO loads a skill without a file, like `skill://opencode/SKILL.md`, from its content.
        location: isAbsolute(skill.path) ? skill.path : "<built-in>",
        content: skill.content,
      })),
    );
    assert.equal(input.$, Bun.$);
    assert.throws(() => {
      input.experimental_workspace.register("test", {
        name: "test",
        description: "test",
        configure: (workspace) => workspace,
        async create() {
          assert.fail("unused workspace");
        },
        async remove() {
          assert.fail("unused workspace");
        },
        target: () => ({ type: "local", directory }),
      });
    }, /unsupported/);
  }
  {
    const client = fixture.bridge.input.client;
    const created = await client.session.create({
      body: { parentID: fixture.session.id, title: "child" },
    });
    if (created.data === undefined) throw new Error(JSON.stringify(created.error));
    const id = created.data.id;
    const updated = await client.session.update({ path: { id }, body: { title: "renamed" } });
    assert.equal(updated.data?.title, "renamed");
    assert.deepEqual(legacyPermissions.parse(updated.data).permission, []);
    assert.equal((await client.session.get({ path: { id } })).data?.parentID, fixture.session.id);
    assert.ok((await client.session.list()).data?.some((session) => session.id === id) === true);
    assert.deepEqual((await client.session.status()).data?.[id], { type: SessionStatusKind.Idle });
    const todo = await client.session.todo({ path: { id } });
    assert.equal(todo.response.status, 200);
    assert.deepEqual(todo.data, []);
    const children = await client.session.children({ path: { id } });
    assert.equal(children.response.status, 501);
    assert.equal((await client.session.delete({ path: { id } })).data, true);
    assert.equal(
      (await fixture.context.session.list({ directory })).data.some((session) => session.id === id),
      false,
    );
    const missing = await Promise.all([
      client.session.get({ path: { id } }),
      client.session.update({ path: { id }, body: { title: "gone" } }),
      client.session.delete({ path: { id } }),
    ]);
    for (const { response, error } of missing) {
      assert.equal(response.status, 404, JSON.stringify(error));
      notFoundBody.parse(error);
    }
  }
  {
    const calls: Array<{ cursor: string | undefined; signal: AbortSignal | undefined }> = [];
    const context = {
      ...fixture.context,
      session: {
        ...fixture.context.session,
        async list(
          input?: Parameters<typeof fixture.context.session.list>[0],
          options?: Parameters<typeof fixture.context.session.list>[1],
        ) {
          calls.push({ cursor: input?.cursor, signal: options?.signal });
          return input?.cursor === "page-two"
            ? { data: [{ ...fixture.session, id: "second" }], cursor: {} }
            : { data: [fixture.session], cursor: { next: "page-two" } };
        },
      },
    };
    const bridge = createClientBridge(context, {
      emit: () => Promise.reject(new Error("toast transport is down")),
    });
    try {
      const shown = await bridge.input.client.tui.showToast({ body: fixtureToast });
      assert.equal(shown.data, true, JSON.stringify(shown.error));
      const controller = new AbortController();
      const sessions = await bridge.input.client.session.list({ signal: controller.signal });
      assert.deepEqual(
        sessions.data?.map((session) => session.id),
        [fixture.session.id, "second"],
      );
      assert.deepEqual(
        calls.map((call) => call.cursor),
        [undefined, "page-two"],
      );
      controller.abort();
      assert.ok(calls.every((call) => call.signal?.aborted === true));
    } finally {
      await bridge.close();
    }
  }
  {
    let calls = 0;
    const context = {
      ...fixture.context,
      session: {
        ...fixture.context.session,
        async list(
          _input?: Parameters<typeof fixture.context.session.list>[0],
          options?: Parameters<typeof fixture.context.session.list>[1],
        ) {
          options?.signal?.throwIfAborted();
          calls += 1;
          // Yield to the event loop so a runaway pager cannot starve the bounding timer.
          await new Promise<void>((resolve) => setImmediate(resolve));
          return { data: [fixture.session], cursor: { next: "loop" } };
        },
      },
    };
    const bridge = createClientBridge(context, {
      emit: () => Promise.reject(new Error("unused toast transport")),
    });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("pagination did not terminate"));
      }, 5_000);
    });
    try {
      const sessions = await Promise.race([
        bridge.input.client.session.list({ signal: controller.signal }),
        bounded,
      ]);
      assert.deepEqual(
        sessions.data?.map((session) => session.id),
        [fixture.session.id],
      );
      assert.equal(calls, 2);
    } finally {
      clearTimeout(timer);
      await bridge.close();
    }
  }
  {
    const baseline = await fixture.bridge.input.client.provider.list();
    const baselineModels = baseline.data?.all.find(
      (provider) => provider.id === "omsago-test",
    )?.models;
    assert.ok(baselineModels?.["scripted"] !== undefined);
    assert.match(baselineModels["scripted"].release_date, /^\d{4}-\d{2}-\d{2}$/);
    const listed = await fixture.context.model.list();
    const valid = listed.data.find(
      (model) => model.providerID === "omsago-test" && model.id === "scripted",
    );
    assert.ok(valid !== undefined);
    const context = {
      ...fixture.context,
      model: {
        ...fixture.context.model,
        async list(
          input?: Parameters<typeof fixture.context.model.list>[0],
          options?: Parameters<typeof fixture.context.model.list>[1],
        ) {
          const models = await fixture.context.model.list(input, options);
          const invalid = { ...valid, id: "bad-date", time: { released: Number.MAX_SAFE_INTEGER } };
          return { ...models, data: [...models.data, invalid] };
        },
      },
    };
    const bridge = createClientBridge(context, {
      emit: () => Promise.reject(new Error("unused toast transport")),
    });
    try {
      const providers = await bridge.input.client.provider.list();
      assert.equal(providers.response.status, 200, JSON.stringify(providers.error));
      const models = providers.data?.all.find((provider) => provider.id === "omsago-test")?.models;
      assert.ok(models !== undefined);
      const { "bad-date": degraded, ...intact } = models;
      assert.equal(degraded?.release_date, "");
      assert.equal(degraded.name, valid.name);
      assert.deepEqual(intact, baselineModels);
    } finally {
      await bridge.close();
    }
  }
  {
    const tui = fixture.bridge.input.client.tui;
    const shown = await tui.showToast({ body: fixtureToast });
    assert.equal(shown.response.status, 200);
    assert.equal(shown.data, true);
    const invalid = await tui.showToast();
    assert.equal(invalid.response.status, 400);
    assert.equal((await tui.openHelp()).response.status, 501);
  }
  await verifySelectiveHistory(fixture.context, fixture.session);
  return {
    discovery: "passed",
    sessions: "passed",
    sessionPermissions: await verifyPermissions(fixture.context),
    notFound: "passed",
    pagination: "passed",
    cursorCycle: "passed",
    invalidReleaseDate: "passed",
    selectiveHistory: "passed",
    toasts: "passed",
  } as const;
}
