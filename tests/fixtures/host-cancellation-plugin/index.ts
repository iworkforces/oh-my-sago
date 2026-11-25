import assert from "node:assert/strict";
import { Plugin } from "@opencode/plugin";
import { raceAbort } from "../../../src/client/signal.js";
import { verifyBridgeCancellation } from "./bridge.js";

export default Plugin.define({
  id: "host-cancellation-fixture",
  async setup(context) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = "fixture-hold-native-call";
    const registration = await context.command.transform((editor) => {
      editor.add({
        name: held,
        async execute() {
          entered.resolve();
          await release.promise;
        },
      });
      editor.add({
        name: "fixture-host-cancellation",
        async execute({ sessionID }) {
          const pinned = context.app.version === "2.4.1";
          const deadline = AbortSignal.timeout(10_000);
          const reason = new Error("caller abandoned native call");
          const isCallerReason = (error: unknown) => error === reason;
          const isInterruption = (error: unknown) =>
            isCallerReason(error) ||
            (error instanceof Error && ["AbortError", "InterruptError"].includes(error.name));

          const before = AbortSignal.abort(reason);
          const lookup = context.session.get({ sessionID }, { signal: before });
          await assert.rejects(raceAbort(before, lookup), isCallerReason);
          if (pinned) assert.equal((await lookup).id, sessionID);
          else await assert.rejects(lookup, isInterruption);

          const other = await context.session.create({
            location: { directory: context.location.directory },
          });
          await verifyBridgeCancellation(context, other.id, deadline);
          const during = new AbortController();
          const command = context.session.command(
            { sessionID: other.id, name: held, text: "" },
            { signal: during.signal },
          );
          const caller = raceAbort(during.signal, command);
          try {
            // Only abort once the native command is executing. A startup failure isn't cancellation.
            await raceAbort(
              deadline,
              Promise.race([
                entered.promise,
                caller.then(() => assert.fail("command did not block")),
              ]),
            );
            during.abort(reason);
            await assert.rejects(raceAbort(deadline, caller), isCallerReason);
            if (!pinned) await assert.rejects(raceAbort(deadline, command), isInterruption);
          } finally {
            release.resolve();
          }
          if (pinned) await raceAbort(deadline, command);
        },
      });
    });
    return registration.dispose;
  },
});
