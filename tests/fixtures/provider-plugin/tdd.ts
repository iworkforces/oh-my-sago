import { z } from "zod";
import { tddPolicy } from "../../../src/domains/tdd.js";
import { ContentKind, MessageRole } from "../../../src/enums.js";
import { answer, type Script } from "../scripted-provider.js";
import { call, planningAgentHeader, planningFixture } from "./planning.js";

export const tddFixture = {
  parent: "Test-first case: hand the quick task to its category.",
  child: "Test-first case: the quick task itself.",
  /** The name OmO gives Sisyphus-Junior, whose child a category task runs as. */
  junior: "Sisyphus-Junior",
} as const;

/** The agent a test-first case request ran as, and whether omsago's policy reached it. */
export const tddReport = z.strictObject({ agent: z.string(), policy: z.boolean() });

export function tddScript(request: Parameters<Script>[0]): Awaited<ReturnType<Script>> | undefined {
  const user = request.prompt.findLast((message) => message.role === MessageRole.User);
  const input =
    user?.role === MessageRole.User
      ? user.content.flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
      : [];
  const child = input.some((text) => text.includes(tddFixture.child));
  if (!child && !input.some((text) => text.includes(tddFixture.parent))) return undefined;
  const agent = request.headers?.[planningAgentHeader] ?? "";
  const system = request.prompt
    .flatMap((message) => (message.role === MessageRole.System ? [message.content] : []))
    .join("\n");
  const report = { agent, policy: system.includes(tddPolicy) } satisfies z.infer<typeof tddReport>;
  // Sisyphus runs the quick task through its category, whose child is Sisyphus-Junior, then reports.
  if (
    child ||
    agent !== planningFixture.sisyphus ||
    request.prompt.some((message) => message.role === MessageRole.Tool)
  )
    return answer(JSON.stringify(report));
  return call(
    "task",
    {
      description: "Run the quick test-first task",
      prompt: tddFixture.child,
      category: "quick",
      run_in_background: false,
      load_skills: [],
    },
    "tdd-quick",
  );
}
