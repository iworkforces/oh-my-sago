import { Plugin } from "@opencode/plugin";
import { NativeSessionHook } from "../../../src/hooks.js";

/** Ends a failing turn at once, as OpenCode does after its last retry about 90 seconds later. */
export default Plugin.define({
  id: "omsago-fallback-fixture",
  async setup(context) {
    const { dispose } = await context.session.hook(NativeSessionHook.Retry, (event) => {
      event.decision = { retry: false };
    });
    return dispose;
  },
});
