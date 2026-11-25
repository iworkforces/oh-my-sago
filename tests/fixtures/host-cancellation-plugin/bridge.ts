import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import { createClientBridge } from "../../../src/client/index.js";
import { promptRoutes } from "../../../src/client/prompts.js";
import { IdleHolds } from "../../../src/client/sessions.js";
import { raceAbort } from "../../../src/client/signal.js";
import { ClientSessionState } from "../../../src/client/state.js";
import { PartKind, PermissionEffect, SessionOperation } from "../../../src/enums.js";

export async function verifyBridgeCancellation(
  context: Plugin.Context,
  sessionID: string,
  deadline: AbortSignal,
): Promise<void> {
  const reason = new Error("fixture caller abandoned legacy request");
  let lookups = 0;
  const observed: Plugin.Context = {
    ...context,
    session: {
      ...context.session,
      get(input, options) {
        lookups++;
        return context.session.get(input, options);
      },
    },
  };
  const bridge = createClientBridge(
    observed,
    { emit: () => Promise.resolve() },
    { successorMs: 0 },
  );
  try {
    await assert.rejects(
      raceAbort(
        deadline,
        bridge.input.client.session.get({
          path: { id: sessionID },
          signal: AbortSignal.abort(reason),
        }),
      ),
      (error) => error === reason,
    );
    assert.equal(lookups, 0, "a pre-aborted legacy request reached native dispatch");
  } finally {
    await bridge.close();
  }

  const initial = await raceAbort(deadline, context.session.get({ sessionID }));
  for (const { after, permissions } of [
    { after: "lookup", permissions: initial.permissions },
    {
      after: "write",
      permissions: [
        ...(initial.permissions ?? []),
        { action: "shell", resource: "*", effect: PermissionEffect.Deny },
      ],
    },
  ] as const) {
    const caller = new AbortController();
    lookups = 0;
    let prompts = 0;
    const prompt = promptRoutes(
      {
        ...observed,
        session: {
          ...observed.session,
          async get(input, options) {
            const session = await observed.session.get(input, options);
            if (after === "lookup") caller.abort(reason);
            return session;
          },
          async update(input, options) {
            await context.session.update(input, options);
            if (after === "write") caller.abort(reason);
          },
          prompt(input, options) {
            prompts++;
            return context.session.prompt(input, options);
          },
        },
      },
      new ClientSessionState(),
      new IdleHolds(),
    );
    const request = new Request("http://omsago.invalid/session/fixture/prompt_async", {
      method: "POST",
      signal: caller.signal,
      body: JSON.stringify({
        noReply: true,
        tools: { bash: false },
        parts: [{ type: PartKind.Text, text: "abandoned before admission" }],
      }),
    });
    // Await the route itself, not its caller race, so state is checked after it drains.
    const result = await raceAbort(
      deadline,
      prompt(request, sessionID, SessionOperation.PromptAsync).catch((error: unknown) => error),
    );
    assert.equal(lookups, 1, "the prompt did not reach the native permissions prerequisite");
    const session = await raceAbort(deadline, context.session.get({ sessionID }));
    assert.deepEqual(
      session.permissions,
      permissions,
      `unexpected persisted permissions when abort follows ${after}`,
    );
    assert.equal(
      prompts,
      0,
      `abandoned prompt reached native admission after permissions ${after}`,
    );
    assert.equal(result, reason, `the route did not stop after permissions ${after}`);
  }
}
