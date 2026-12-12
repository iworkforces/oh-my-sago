import type { Config } from "@opencode-ai/sdk";
import type { Plugin } from "@opencode/plugin";
import { ContentKind, OmoAgentName } from "../enums.js";
import { NativeSessionHook } from "../hooks.js";
import { roleIDs } from "./planning.js";

/**
 * The test-first policy OmO's Sisyphus and Sisyphus-Junior follow while `sisyphus_agent.tdd` is on.
 */
export const tddPolicy: string = [
  "OmO's sisyphus_agent.tdd is on: work test-first on every change to behavior that a test can observe. This policy supersedes generic guidance in agent, ultrawork, and task-tool prompts that adds tests only on request or after the change. Follow explicit user instructions about tests.",
  "1. Red: before you change production code, write or extend the test that states the intended behavior, in the suite the repository keeps for that code, and run it to see it fail for the expected reason. A test that already fails for that reason counts. For a bug, that failing test is the reproduction.",
  "2. Green: make the smallest production change that passes it, then run the related tests.",
  "3. Refactor only while those tests pass, and run them again afterwards.",
  "Report the failing and passing runs as evidence. Prose, documentation, prompt wording, configuration values, and visual-only changes have no test seam and get no test. Where the repository keeps no tests for that kind of code, say so and verify by running the change instead of building a harness.",
].join("\n");

/**
 * Gives every request of OmO's Sisyphus and Sisyphus-Junior the policy, under the name OmO gave
 * each as well as its own.
 */
export async function registerTdd(
  context: Plugin.Context,
  configured: Config["agent"],
): Promise<() => Promise<void>> {
  const agents = new Set([
    ...roleIDs(configured, OmoAgentName.Sisyphus),
    ...roleIDs(configured, OmoAgentName.SisyphusJunior),
  ]);
  const onContext = await context.session.hook(NativeSessionHook.Context, (event) => {
    if (agents.has(event.agent)) event.system.push({ type: ContentKind.Text, text: tddPolicy });
  });
  return onContext.dispose;
}
