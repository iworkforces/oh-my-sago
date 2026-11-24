import {
  ContentKind,
  LegacyTool,
  MessageRole,
  NativeAgentName,
  NativeTool,
} from "../../../src/enums.js";
import { answer, type Script } from "../scripted-provider.js";

export const planningAgentHeader = "x-omsago-planning-agent";
const inlinePlanPrefix = "Fathos inline plan:";

export const planningFixture = {
  metis: "Metis - Plan Consultant",
  momus: "Momus - Plan Critic",
  parent: "Help me plan a safe migration for the queue index.",
  child: "Propose a safe migration for the queue index.",
  standalone: "Standalone proposal: inspect, test, and report on the queue index.",
  advice: "Check whether the queue index contains duplicate job keys.",
  draft: "First proposal: backfill the queue index before switching readers.",
  rejection: "[REJECT] Specify what happens when the backfill finds a duplicate job key.",
  revised: "Revised proposal: quarantine duplicate job keys before switching readers.",
  approval: "[OKAY] Quarantining duplicate job keys makes the reader switch safe.",
  pathRequest: "Ask Momus to review the saved queue plan.",
  savedPlan: ".omo/plans/saved-queue-plan.md",
  pathReview: "The saved plan reached the normal Momus review.",
} as const;

const blockedTools = new Set<string>([
  LegacyTool.Write,
  LegacyTool.Edit,
  LegacyTool.Bash,
  NativeTool.WriteFile,
  NativeTool.EditFile,
  NativeTool.RunShell,
  "apply_patch",
  "plan_enter",
  "plan_exit",
  "start_work",
  "task",
  "subagent",
  "call_omo_agent",
  "question",
]);

const { metis, momus, parent, child, standalone, advice, draft, rejection, revised, approval } =
  planningFixture;

const stages = [
  { agent: metis, prompt: child, result: advice },
  { agent: NativeAgentName.Plan, prompt: `${child}\n${advice}`, result: draft },
  {
    agent: momus,
    prompt: `${inlinePlanPrefix}\n${draft}\n\n${child}`,
    result: rejection,
  },
  { agent: NativeAgentName.Plan, prompt: `${child}\n${draft}\n${rejection}`, result: revised },
  {
    agent: momus,
    prompt: `${inlinePlanPrefix}\n${revised}\n\n${child}`,
    result: approval,
  },
] as const;

function task(step: { readonly agent: string; readonly prompt: string }, index: number) {
  return {
    ...answer(""),
    content: [
      {
        type: ContentKind.ToolCall,
        toolCallId: `planning-fixture-${index}`,
        toolName: "task",
        input: JSON.stringify({
          description: "Consult a planner without starting work",
          prompt: step.prompt,
          subagent_type: step.agent,
          run_in_background: false,
          load_skills: [],
        }),
      },
    ],
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
  };
}

export function planningScript(
  request: Parameters<Script>[0],
): Awaited<ReturnType<Script>> | undefined {
  const agent = request.headers?.[planningAgentHeader];
  const input = request.prompt
    .flatMap((message) => (message.role === MessageRole.User ? message.content : []))
    .flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
    .join("\n");
  const { pathRequest, savedPlan, pathReview } = planningFixture;
  if (
    !input.includes(parent) &&
    !input.includes(child) &&
    !input.includes(pathRequest) &&
    !input.includes(savedPlan)
  )
    return undefined;
  if (agent === undefined) return answer("No native agent ID on the planning fixture request");
  const inlineInstructions = request.prompt.some(
    (message) => message.role === MessageRole.System && message.content.includes(inlinePlanPrefix),
  );
  const results = request.prompt
    .flatMap((message) => (message.role === MessageRole.Tool ? message.content : []))
    .flatMap((part) =>
      part.type === ContentKind.ToolResult && part.toolName === "task"
        ? [JSON.stringify(part.output)]
        : [],
    );
  if (input.includes(pathRequest)) {
    const [result] = results;
    if (result === undefined) return task({ agent: momus, prompt: savedPlan }, 0);
    return answer(result.includes(pathReview) ? pathReview : "Saved plan review failed");
  }
  if (input.includes(parent)) {
    if (agent === NativeAgentName.Build && inlineInstructions)
      return answer("Native Build received the Sisyphus planning policy");
    if (!inlineInstructions) {
      const [result] = results;
      if (result === undefined) return task({ agent: NativeAgentName.Plan, prompt: child }, 0);
      return answer(
        result.includes(standalone) ? standalone : "Parent received no standalone plan",
      );
    }
    for (const [index, stage] of stages.entries()) {
      const result = results[index];
      if (result === undefined) return task(stage, index);
      if (!result.includes(stage.result))
        return answer(
          `Planning stage ${index + 1} did not return the expected evidence: ${result}`,
        );
    }
    return answer(`${revised}\n${approval}`);
  }
  switch (agent) {
    case metis:
      return answer(advice);
    case momus:
      if (input === savedPlan)
        return answer(inlineInstructions ? "Saved reviews must retain stock Momus" : pathReview);
      if (!inlineInstructions) return answer("Momus did not receive inline review instructions");
      if (input.includes(revised)) return answer(approval);
      if (input.includes(draft)) return answer(rejection);
      return answer("Momus received no proposal to review");
    case NativeAgentName.Plan:
      return answer(standalone);
    case "fathos": {
      const tools = (request.tools ?? []).map(({ name }) => name);
      const blocked = tools.filter((name) => blockedTools.has(name));
      if (blocked.length > 0)
        return answer(`Unexpected writable or handoff tools: ${blocked.join(", ")}`);
      if (!tools.includes(NativeTool.ReadFile) && !tools.includes(LegacyTool.Read))
        return answer(`Read tool not available: ${tools.join(", ")}`);
      if (input.includes(rejection)) return answer(revised);
      if (input.includes(advice)) return answer(draft);
      return answer(standalone);
    }
    default:
      return answer(`Unexpected agent for the planning fixture: ${agent}`);
  }
}
