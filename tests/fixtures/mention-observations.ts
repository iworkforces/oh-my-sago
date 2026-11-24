import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import type { Session } from "@opencode/schema/session";
import type { Part, TextPartInput } from "@opencode-ai/sdk";
import type { ClientBridge } from "../../src/client/index.js";
import type { LegacyEventSink } from "../../src/client/events.js";
import { raceAbort } from "../../src/client/signal.js";
import { promptFilesMetadata } from "../../src/prompt-files.js";
import type { LegacyAttachment, MentionOutcome } from "./mention-cases.js";
import { imageExpectation } from "./mention-provenance-review-cases.js";

export const reply = "mention fixture reply";
type UserIdentity = { readonly sessionID: string; readonly messageID: string };
type Readback = { readonly identity: UserIdentity; readonly parts: readonly Part[] };

export function mentionObservations(
  context: Plugin.Context,
  bridge: ClientBridge,
  providerTexts: ReadonlySet<string>,
): {
  readonly sink: LegacyEventSink;
  readonly hook: Map<string, readonly Part[]>;
  readonly accepted: Map<string, readonly Part[]>;
  readonly verify: (sessionID: Session.ID, expected: MentionOutcome) => Promise<Readback>;
} {
  const hook = new Map<string, readonly Part[]>();
  const accepted = new Map<string, readonly Part[]>();
  const updates = new Map<string, Part[]>();
  const settled = new Set<string>();
  const waiting = new Map<string, () => void>();
  const client = bridge.input.client;
  return {
    hook,
    accepted,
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
    async verify(sessionID, expectation) {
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
      const expected = imageExpectation(expectation, user, context.app.version);
      assert.ok(
        records.some(
          (record) =>
            record.type === "assistant" &&
            record.content.some((part) => part.type === "text" && part.text === reply),
        ),
        "the scripted provider did not finish the mention turn without hidden markers",
      );
      if (expected.legacy.parts !== undefined)
        assert.ok(
          providerTexts.has(expected.native.text),
          "provider did not receive the joined text",
        );
      const identity = { sessionID, messageID: user.id };
      const hooked = hook.get(sessionID);
      assert.ok(hooked, "chat.message did not see the turn");
      assert.equal(user.text, expected.native.text, "stored native text");
      const files = (user.files ?? []).map(
        ({ name, source, mention, description, mime, data }, index) => ({
          name,
          source,
          ...(mention === undefined ? {} : { mention }),
          ...(description === undefined ? {} : { description }),
          ...(expected.native.files[index]?.mime === undefined ? {} : { mime }),
          ...(expected.native.files[index]?.data === undefined ? {} : { data }),
        }),
      );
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

      const parts = await readParts(client, identity, signal);
      if (expected.native.sidecar === false)
        assert.equal(user.metadata?.[promptFilesMetadata], undefined, "redundant provenance");
      if (expected.provenance === true) {
        const receipt = {
          hooked,
          accepted: accepted.get(sessionID) ?? hooked,
          native: user,
          parts,
          emitted: updates.get(sessionID),
        };
        await Bun.write(
          `${context.location.directory}/${sessionID}-provenance.json`,
          JSON.stringify(receipt, null, 2),
        );
        const stored = JSON.stringify(user.metadata);
        assert.ok(!stored?.includes("data:"), "attachment URL leaked into metadata");
        if (files.length === 0) assert.equal(user.metadata?.[promptFilesMetadata], undefined);
        const legacyFiles = parts.filter((part) => part.type === "file");
        for (const [index, file] of (user.files ?? []).entries()) {
          if (file.source.type === "inline")
            assert.equal(legacyFiles[index]?.url, `data:${file.mime};base64,${file.data}`);
          assert.ok(
            file.data === "" || !stored?.includes(file.data),
            "attachment bytes leaked into metadata",
          );
        }
      }
      checkLegacy(hooked, expected.hook, identity);
      checkLegacy(parts, expected.legacy, identity);
      const emitted = (updates.get(sessionID) ?? []).filter((part) => part.messageID === user.id);
      assert.deepEqual(emitted, parts, "legacy message.part.updated must describe the same parts");
      return { identity, parts };
    },
  };
}

export async function readParts(
  client: ClientBridge["input"]["client"],
  { sessionID, messageID }: UserIdentity,
  signal: AbortSignal,
): Promise<Part[]> {
  const [list, single] = await Promise.all([
    client.session.messages({ path: { id: sessionID }, signal }),
    client.session.message({ path: { id: sessionID, messageID }, signal }),
  ]);
  const listed = list.data?.find((entry) => entry.info.id === messageID);
  assert.ok(listed, JSON.stringify(list.error));
  assert.ok(single.data, JSON.stringify(single.error));
  assert.equal(listed.info.sessionID, sessionID);
  assert.equal(single.data.info.id, messageID);
  assert.deepEqual(single.data.parts, listed.parts, "legacy single and list parts differ");
  return listed.parts;
}

function checkLegacy(
  parts: readonly Part[],
  expected: MentionOutcome["hook"],
  identity: UserIdentity,
): void {
  const ids = new Set<string>();
  const texts: TextPartInput[] = [];
  const attachments: LegacyAttachment[] = [];
  for (const part of parts) {
    assert.equal(part.sessionID, identity.sessionID);
    assert.equal(part.messageID, identity.messageID);
    assert.ok(!ids.has(part.id), `duplicate part ID ${part.id}`);
    ids.add(part.id);
    if (part.type === "text") {
      const { sessionID: _sessionID, messageID: _messageID, ...text } = part;
      texts.push(text);
    }
    if (part.type === "file") {
      const { type, id, mime, filename, url, source } = part;
      const fixture = expected.attachments[attachments.length];
      attachments.push({
        type,
        ...(fixture?.type === "file" && fixture.url !== undefined ? { url } : {}),
        ...(fixture?.type === "file" && fixture.id !== undefined ? { id } : {}),
        ...(fixture?.type === "file" && fixture.mime !== undefined ? { mime } : {}),
        ...(filename === undefined ? {} : { filename }),
        ...(source === undefined ? {} : { source }),
      });
    }
    if (part.type === "agent") {
      const { type, name, source } = part;
      attachments.push({ type, name, ...(source === undefined ? {} : { source }) });
    }
  }
  if (expected.parts === undefined) {
    assert.deepEqual(
      texts.map((part) => part.text),
      [expected.text],
      "expected one legacy text part",
    );
  } else {
    assert.deepEqual(
      texts.map(({ id, ...part }, index) =>
        expected.parts?.[index]?.id === undefined ? part : { id, ...part },
      ),
      expected.parts,
      "legacy text parts and annotations",
    );
  }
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
