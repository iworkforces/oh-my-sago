import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import type { Session } from "@opencode/schema/session";
import type { Part } from "@opencode-ai/sdk";
import type { ClientBridge } from "../../src/client/index.js";
import type { LegacyEventSink } from "../../src/client/events.js";
import { raceAbort } from "../../src/client/signal.js";
import type { LegacyAttachment, MentionOutcome } from "./mention-cases.js";

export const reply = "mention fixture reply";

export function mentionObservations(
  context: Plugin.Context,
  bridge: ClientBridge,
): {
  readonly sink: LegacyEventSink;
  readonly hook: Map<string, readonly Part[]>;
  readonly verify: (sessionID: Session.ID, expected: MentionOutcome) => Promise<void>;
} {
  const hook = new Map<string, readonly Part[]>();
  const updates = new Map<string, Part[]>();
  const settled = new Set<string>();
  const waiting = new Map<string, () => void>();
  const client = bridge.input.client;
  return {
    hook,
    sink: {
      async event({ event }) {
        if (event.type === "message.part.updated") {
          const { part } = event.properties;
          const parts = updates.get(part.sessionID) ?? [];
          parts.push(part);
          updates.set(part.sessionID, parts);
        }
        if (event.type === "session.idle") {
          const { sessionID } = event.properties;
          settled.add(sessionID);
          waiting.get(sessionID)?.();
        }
      },
    },
    async verify(sessionID, expected) {
      const signal = AbortSignal.timeout(10_000);
      if (!settled.has(sessionID)) {
        const { resolve, promise } = Promise.withResolvers<void>();
        waiting.set(sessionID, resolve);
        try {
          await raceAbort(signal, promise);
        } finally {
          waiting.delete(sessionID);
        }
      }
      const records = await context.session.context({ sessionID }, { signal });
      const users = records.filter((record) => record.type === "user");
      const [user] = users;
      assert.ok(users.length === 1 && user !== undefined, "expected one stored native user record");
      assert.ok(
        records.some(
          (record) =>
            record.type === "assistant" &&
            record.content.some((part) => part.type === "text" && part.text === reply),
        ),
        "the scripted provider did not finish the mention turn without hidden markers",
      );
      const identity = { sessionID, messageID: user.id };
      const hooked = hook.get(sessionID);
      assert.ok(hooked, "chat.message did not see the turn");
      checkLegacy(hooked, expected.hook, identity);
      assert.equal(user.text, expected.native.text, "stored native text");
      const files = (user.files ?? []).map(({ name, source, mention, description }) => ({
        name,
        source,
        ...(mention === undefined ? {} : { mention }),
        ...(description === undefined ? {} : { description }),
      }));
      assert.deepEqual(
        files,
        expected.native.files,
        "stored native file identity, provenance and mention",
      );
      assert.deepEqual(user.agents ?? [], expected.native.agents, "stored native agent mentions");
      for (const attachment of [...files, ...(user.agents ?? [])]) {
        const mention = attachment.mention;
        if (mention !== undefined)
          assert.equal(user.text.slice(mention.start, mention.end), mention.text);
      }

      const [list, single] = await Promise.all([
        client.session.messages({ path: { id: sessionID }, signal }),
        client.session.message({ path: { id: sessionID, messageID: user.id }, signal }),
      ]);
      const listed = list.data?.find((entry) => entry.info.id === user.id);
      assert.ok(listed, JSON.stringify(list.error));
      assert.ok(single.data, JSON.stringify(single.error));
      assert.equal(listed.info.sessionID, sessionID);
      assert.equal(single.data.info.id, user.id);
      assert.deepEqual(single.data.parts, listed.parts, "legacy single and list parts differ");
      checkLegacy(listed.parts, expected.legacy, identity);
      const emitted = (updates.get(sessionID) ?? []).filter((part) => part.messageID === user.id);
      assert.deepEqual(
        emitted,
        listed.parts,
        "legacy message.part.updated must describe the same parts",
      );
    },
  };
}

function checkLegacy(
  parts: readonly Part[],
  expected: MentionOutcome["hook"],
  identity: { readonly sessionID: string; readonly messageID: string },
): void {
  const ids = new Set<string>();
  const texts = [];
  const attachments: LegacyAttachment[] = [];
  for (const part of parts) {
    assert.equal(part.sessionID, identity.sessionID);
    assert.equal(part.messageID, identity.messageID);
    assert.ok(!ids.has(part.id), `duplicate part ID ${part.id}`);
    ids.add(part.id);
    if (part.type === "text") texts.push(part.text);
    if (part.type === "file") {
      const { type, filename, url, source } = part;
      attachments.push({
        type,
        url,
        ...(filename === undefined ? {} : { filename }),
        ...(source === undefined ? {} : { source }),
      });
    }
    if (part.type === "agent") {
      const { type, name, source } = part;
      attachments.push({ type, name, ...(source === undefined ? {} : { source }) });
    }
  }
  assert.deepEqual(texts, [expected.text], "expected one legacy text part");
  assert.deepEqual(
    attachments,
    expected.attachments,
    "legacy attachment identity, source and selected range",
  );
  for (const attachment of attachments) {
    const selection = attachment.type === "file" ? attachment.source?.text : attachment.source;
    if (selection !== undefined)
      assert.equal(expected.text.slice(selection.start, selection.end), selection.value);
  }
}
