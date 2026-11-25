import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Plugin } from "@opencode/plugin";
import { abortedBy, raceAbort } from "../../../src/client/signal.js";
import { verifyBridgeCancellation } from "./bridge.js";

export default Plugin.define({
  id: "host-cancellation-fixture",
  async setup(context) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    let started = false;
    const held = "fixture-hold-native-call";
    const registration = await context.command.transform((editor) => {
      editor.add({
        name: held,
        async execute() {
          started = true;
          entered.resolve();
          await release.promise;
          finished.resolve();
        },
      });
      editor.add({
        name: "fixture-host-cancellation",
        async execute({ sessionID }) {
          const deadline = AbortSignal.timeout(10_000);
          const reason = new Error("caller abandoned native call");
          const interrupted = (signal: AbortSignal, error: unknown) =>
            abortedBy(signal, error) ||
            (signal.aborted && error instanceof Error && error.name === "InterruptError");

          const before = AbortSignal.abort(reason);
          const nativeBefore = await raceAbort(
            deadline,
            context.session.get({ sessionID }, { signal: before }).then(
              (session) => {
                assert.equal(session.id, sessionID);
                return "completed-despite-pre-abort" as const;
              },
              (error: unknown) => {
                if (!interrupted(before, error)) throw error;
                return "rejected-with-abort" as const;
              },
            ),
          );

          const other = await raceAbort(
            deadline,
            context.session.create({ location: { directory: context.location.directory } }),
          );
          await verifyBridgeCancellation(context, other.id, deadline);
          const during = new AbortController();
          const command = context.session
            .command({ sessionID: other.id, name: held, text: "" }, { signal: during.signal })
            .then(
              () => "completed" as const,
              (error: unknown) => {
                if (!interrupted(during.signal, error)) throw error;
                return "interrupted" as const;
              },
            );
          const caller = raceAbort(during.signal, command);
          const observation = new AbortController();
          let checkpoint: Awaited<typeof command> | "pending";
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
            await assert.rejects(raceAbort(deadline, caller), (error) => error === reason);
            // Give the host a bounded chance to interrupt the still-held command before release.
            checkpoint = await raceAbort(
              deadline,
              Promise.race([
                command,
                delay(1_000, "pending" as const, { signal: observation.signal }),
              ]),
            );
            assert.notEqual(checkpoint, "completed", "native command completed while still held");
          } finally {
            observation.abort();
            release.resolve();
            const drain = AbortSignal.timeout(10_000);
            try {
              await raceAbort(drain, command);
            } finally {
              if (started) await raceAbort(drain, finished.promise);
            }
          }
          if (checkpoint === "pending")
            assert.equal(await command, "completed", "native command aborted only after release");
          await raceAbort(
            deadline,
            context.session.update({
              sessionID,
              metadata: {
                "omsago.fixture.cancellation": {
                  caller: {
                    before: "rejected-without-native-call",
                    during: "rejected-while-native-held",
                  },
                  bridge: {
                    afterPrerequisite: "no-permission-write-or-prompt",
                    afterPermissionWrite: "permission-persisted-without-prompt",
                  },
                  native: {
                    before: nativeBefore,
                    during:
                      checkpoint === "interrupted"
                        ? "interrupted-before-release"
                        : "completed-after-release",
                    callback: "released-and-drained",
                  },
                },
              },
            }),
          );
        },
      });
    });
    return registration.dispose;
  },
});
