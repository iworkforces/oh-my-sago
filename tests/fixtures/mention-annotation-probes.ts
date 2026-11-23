import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import type { Session } from "@opencode/schema/session";
import type { ClientBridge } from "../../src/client/index.js";
import { marker } from "./mention-cases.js";
import { readParts } from "./mention-observations.js";
import { testModel } from "./scripted-provider.js";

type Client = ClientBridge["input"]["client"];

export async function rejectMalformedAnnotations(
  context: Plugin.Context,
  client: Client,
  sessionID: Session.ID,
): Promise<void> {
  const input = { sessionID };
  const signal = AbortSignal.timeout(10_000);
  const before = await context.session.get(input, { signal });
  const records = await context.session.context(input, { signal });
  const base = { type: "text", text: "malformed probe" };
  const cases = [
    { part: { ...base, metadata: null }, key: "metadata" },
    { part: { ...base, metadata: ["array"] }, key: "metadata" },
    { part: { ...base, metadata: "scalar" }, key: "metadata" },
    { part: { ...base, time: { end: 1 } }, key: "start" },
    { part: { ...base, time: { start: "now" } }, key: "start" },
    { part: { ...base, time: { start: 0, end: null } }, key: "end" },
    { part: { ...base, time: { start: 0, extra: true } }, key: "extra" },
    { part: { ...base, unknownField: true }, key: "unknownField" },
    { part: { ...base, type: "reasoning" }, key: "type" },
  ];
  for (const method of ["prompt", "promptAsync"] as const) {
    for (const { part, key } of cases) {
      const result = await client.session[method]({
        path: { id: sessionID },
        body: { parts: [{ type: "text", text: base.text }] },
        bodySerializer: () =>
          JSON.stringify({
            parts: [part],
            tools: { read: false },
            model: { providerID: testModel.providerID, modelID: testModel.id },
          }),
        signal,
      });
      assert.equal(
        result.response.status,
        400,
        `${method} accepted malformed ${JSON.stringify(part)}`,
      );
      assert.ok(JSON.stringify(result.error).includes(key), JSON.stringify(result.error));
    }
  }
  const after = await context.session.get(input, { signal });
  assert.equal(after.agent, before.agent);
  assert.deepEqual(after.model, before.model);
  assert.deepEqual(after.permissions, before.permissions);
  assert.deepEqual(await context.session.context(input, { signal }), records);
}

export async function verifyNoticeAnnotationAdmission(
  context: Plugin.Context,
  client: Client,
  sessionID: Session.ID,
): Promise<void> {
  const signal = AbortSignal.timeout(10_000);
  const input = { sessionID };
  const notice = (content: string) =>
    `<system-reminder>\n[BACKGROUND TASK RESULT READY]\n${content}\n</system-reminder>`;
  const old = {
    type: "text",
    id: "handled-notice",
    text: notice("previous result"),
    synthetic: true,
    metadata: { source: "old" },
  } as const;
  const fresh = {
    type: "text",
    id: "fresh-notice",
    text: `${notice("new result")}\n${marker}`,
    time: { start: 35, end: 53 },
  } as const;
  const oldWithMarker = {
    ...old,
    text: old.text.replace("<system-reminder>", `<system-${marker}reminder>`),
  };
  for (const parts of [[old], [oldWithMarker, fresh]]) {
    const result = await client.session.promptAsync({
      path: { id: sessionID },
      body: { parts, model: { providerID: testModel.providerID, modelID: testModel.id } },
      signal,
    });
    assert.equal(result.response.status, 204, JSON.stringify(result.error));
    await context.session.wait(input, { signal });
  }
  const records = await context.session.context(input, { signal });
  const users = records.filter((record) => record.type === "user");
  const [first, last] = users;
  assert.ok(users.length === 2 && first && last, JSON.stringify(users));
  assert.deepEqual(
    users.map((record) => record.text),
    [old.text, notice("new result")],
    "the handled notice must not be admitted twice",
  );
  assert.deepEqual(await readParts(client, { sessionID, messageID: first.id }, signal), [
    { ...old, sessionID, messageID: first.id },
  ]);
  const remaining = await readParts(client, { sessionID, messageID: last.id }, signal);
  const [kept, restoredMarker] = remaining;
  assert.equal(remaining.length, 2);
  assert.deepEqual(kept, { ...fresh, sessionID, messageID: last.id });
  assert.ok(restoredMarker?.type === "text" && restoredMarker.text === marker);
  assert.equal(
    restoredMarker.metadata,
    undefined,
    "a discarded notice left annotations on its marker",
  );

  // Feed a valid older layout back alongside different, same-length text.
  const changed = first.text.replace("previous", "obsolete");
  const admission = await context.session.prompt(
    { sessionID, text: changed, metadata: first.metadata, resume: true },
    { signal },
  );
  await context.session.wait(input, { signal });
  const identity = { sessionID, messageID: admission.id };
  assert.deepEqual(await readParts(client, identity, signal), [
    { ...identity, id: `${identity.messageID}:text`, type: "text", text: changed },
  ]);
}
