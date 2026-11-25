import { realpathSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin } from "@opencode/plugin";
import omsago from "../../../src/index.js";

export default Plugin.define({
  id: omsago.id,
  async setup(context) {
    const instance = crypto.randomUUID();
    if (process.env["OMSAGO_HOST_PREFIX"] !== undefined) {
      // Emit from the CLI's plugin process, resolving OmO from the real source importer's directory.
      const source = fileURLToPath(new URL("../../../src/", import.meta.url));
      const entry = realpathSync(Bun.resolveSync("oh-my-openagent", source));
      const executable = realpathSync(process.execPath);
      process.stderr.write(
        `joint package provenance ${JSON.stringify({ executable, source, entry })}\n`,
      );
    }
    const cleanup = await omsago.setup(context);
    const receipt = { id: omsago.id, instance, directory: context.location.directory };
    await appendFile(
      join(context.location.directory, "cleanup.jsonl"),
      `${JSON.stringify({ ...receipt, event: "setup" })}\n`,
    );
    return async () => {
      await cleanup?.();
      await appendFile(
        join(context.location.directory, "cleanup.jsonl"),
        `${JSON.stringify({ ...receipt, event: "cleanup" })}\n`,
      );
    };
  },
});
