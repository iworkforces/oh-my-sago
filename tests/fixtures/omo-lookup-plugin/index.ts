import { plugin } from "bun";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { omoRuntime } from "../omo-install.js";

const runtime = omoRuntime();

// OmO keeps its OpenCode version lookup to itself, so the fixture exposes it as Bun loads the
// bundle.
plugin({
  name: "omo-opencode-version",
  setup(build) {
    build.onLoad({ filter: new RegExp(`^${RegExp.escape(runtime)}$`) }, async ({ path }) => ({
      contents: `${await Bun.file(path).text()}\nexport { getOpenCodeVersion as omsagoOpenCodeVersion };`,
      loader: "js",
    }));
  },
});

/** Runs OmO's own lookup inside the CLI process and leaves what it resolved in the workspace. */
export default Plugin.define({
  id: "omo-lookup-probe",
  async setup(context) {
    const omo: unknown = await import(pathToFileURL(runtime).href);
    const lookup: unknown = Reflect.get(Object(omo), "omsagoOpenCodeVersion");
    if (typeof lookup !== "function") throw new Error("OmO's bundle has no getOpenCodeVersion");
    await Bun.write(
      join(context.location.directory, "omo-lookup.json"),
      JSON.stringify({
        version: z
          .string()
          .nullable()
          .parse(Reflect.apply(lookup, undefined, [])),
        binPath: process.env["OPENCODE_BIN_PATH"] ?? null,
        which: Bun.which("opencode"),
      }),
    );
  },
});
