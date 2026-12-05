import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Plugin } from "@opencode/plugin";

const tool = "fixture_ping";

export default Plugin.define({
  id: "fixture-mcp-retained",
  async setup(context) {
    const location = { directory: context.location.directory };
    const controller = new AbortController();
    const { signal } = controller;
    // The host publishes mcp.tools.changed about 100 ms before it registers a server's saved
    // tools and announces the registration itself nowhere, so poll the list omsago reads until
    // the tool is there while its server still is not connected.
    const watching = (async () => {
      for (;;) {
        const registered = (await context.tool.list()).some(({ id }) => id === tool);
        const status = (await context.mcp.list({ location })).data.find(
          ({ name }) => name === "fixture",
        )?.status.status;
        if (registered && status === "pending") {
          const report = join(location.directory, "mcp-retained.json");
          // The scenario watches the directory and reads the whole file once it appears.
          writeFileSync(`${report}.tmp`, JSON.stringify({ tool, status }));
          renameSync(`${report}.tmp`, report);
          return;
        }
        await delay(25, undefined, { signal });
      }
    })().catch((error: unknown) => {
      if (!signal.aborted) console.error("fixture-mcp-retained stopped", error);
    });
    return async () => {
      controller.abort();
      await watching;
    };
  },
});
