import { expect, test } from "bun:test";
import { cliVersion } from "./fixtures/cli-host.js";
import { runScenario } from "./fixtures/run-scenario.js";

test("OmO skills and MCPs reach the primary session and a delegated subagent under OpenCode's rules", async () => {
  const result = await runScenario("./skill-mcp-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    runtime: cliVersion(),
    selected: "called",
    base: "called",
    sibling: "unavailable",
    denied: "refused",
    builtin: { gitMaster: "loaded", browser: "loaded", report: "refused" },
    subagent: {
      loadSkills: "injected",
      skill: "skill://opencode",
      builtin: "loaded",
      skillMcp: "called",
      hostMcp: "called",
      denied: ["edit", "lsp_rename", "session_list", "automation_create"],
    },
    reload: "denied",
  });
}, 110_000);
