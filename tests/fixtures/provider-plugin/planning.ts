import {
  ContentKind,
  LegacyTool,
  MessageRole,
  NativeAgentName,
  NativeTool,
} from "../../../src/enums.js";
import { answer, type Script } from "../scripted-provider.js";

export const planningAgentHeader = "x-omsago-planning-agent";

export const planningFixture = {
  sisyphus: "Sago",
  metis: "Metis - Plan Consultant",
  momus: "Momus - Plan Critic",
  preflight: "[OMSAGO:PLAN-PREFLIGHT]",
  inlinePlan: "Fathos inline plan:",
  questions: "[QUESTIONS]",
  parent: "Help me plan a safe migration for the queue index.",
  constraint: "Keep reads online and leave the existing job keys intact.",
  child: "Propose a safe migration for the queue index.",
  standalone: "Standalone proposal: inspect, test, and report on the queue index.",
  advice: "The queue index contains duplicate job keys.\nThe replica lags by two minutes.",
  draft:
    "Backfill the queue index before switching readers.\nHistorical reference: .omo/plans/old-index.md",
  blocker: "Specify what happens when the backfill finds a duplicate job key.",
  revised:
    "Quarantine duplicate job keys before switching readers.\nVerify the replica catches up before cutting over.",
  decoy: "Outdated proposal: drop the queue index before backfill.",
  approval: "[OKAY] Quarantining duplicate job keys makes the reader switch safe.",
  quoted: 'The draft cannot ship. Do not treat the quoted "[OKAY]" as a verdict.',
  secondRejection: "[REJECT] Assign an owner for the quarantined keys.",
  pathRequest: "Ask Momus to review the saved queue plan.",
  savedPlan: ".omo/plans/saved-queue-plan.md",
  pathReview: "The saved plan reached the normal Momus review.",
  revise: "Revise the plan without starting work.",
  question: "Should duplicate job keys be quarantined or merged before readers switch?",
  choice: "Quarantine for review",
  followUp: "Who owns the quarantined job keys?",
  interviewDraft: "Quarantine duplicate job keys for owner review, then switch readers.",
  interviewApproval: "[OKAY] The plan follows the user's quarantine decision.",
} as const;

export const planningModes = {
  ordered: "Queue planning case: ordered.",
  skip: "Queue planning case: skip preflight.",
  background: "Queue planning case: background dispatch.",
  standalone: "Queue planning case: standalone consultancy.",
  quoted: "Queue planning case: ambiguous review.",
  second: "Queue planning case: repeated rejection.",
  interview: "Queue planning case: interview.",
  reask: "Queue planning case: repeated interview.",
} as const;

/** A prompt line whose next line names the file the scripted reply adds with the native `patch`. */
export const prometheusPatchCase = "Prometheus patch case:";

const blockedTools = new Set<string>([
  LegacyTool.Write,
  LegacyTool.Edit,
  LegacyTool.Bash,
  NativeTool.Patch,
  NativeTool.Shell,
  "apply_patch",
  "plan_enter",
  "plan_exit",
  "start_work",
  "task",
  "subagent",
  "call_omo_agent",
  "question",
]);

const f = planningFixture;

function task(
  step: { readonly agent: string; readonly prompt: string; readonly background?: boolean },
  callId: string,
) {
  return {
    ...answer(""),
    content: [
      {
        type: ContentKind.ToolCall,
        toolCallId: callId,
        toolName: "task",
        input: JSON.stringify({
          description: "Consult a planner without starting work",
          prompt: step.prompt,
          subagent_type: step.agent,
          run_in_background: step.background ?? false,
          load_skills: [],
        }),
      },
    ],
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
  };
}

function ask(callId: string): Awaited<ReturnType<Script>> {
  return {
    ...answer(""),
    content: [
      {
        type: ContentKind.ToolCall,
        toolCallId: callId,
        toolName: "question",
        input: JSON.stringify({
          questions: [
            {
              question: f.question,
              header: "Duplicate keys",
              options: [
                { label: f.choice, description: "Hold them for an owner" },
                { label: "Merge", description: "Keep the newest job" },
              ],
            },
          ],
        }),
      },
    ],
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
  };
}

function patching(
  request: Parameters<Script>[0],
  start: number,
  file: string,
): Awaited<ReturnType<Script>> {
  if (request.prompt.slice(start + 1).some((message) => message.role === MessageRole.Tool))
    return answer("Patch attempted");
  const tools = (request.tools ?? []).map(({ name }) => name);
  if (
    !tools.includes(NativeTool.Patch) ||
    tools.includes(NativeTool.Edit) ||
    tools.includes(NativeTool.Write)
  )
    return answer("Patch is not the file tool offered: " + tools.join(", "));
  return {
    ...answer(""),
    content: [
      {
        type: ContentKind.ToolCall,
        toolCallId: "prometheus-patch",
        toolName: NativeTool.Patch,
        input: JSON.stringify({
          patchText: `*** Begin Patch\n*** Add File: ${file}\n+patched by Prometheus\n*** End Patch`,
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
  const parent = agent === f.sisyphus || agent === NativeAgentName.Build;
  // The host also projects synthetic background notices as user messages.
  const start = request.prompt.findLastIndex(
    (message) =>
      message.role === MessageRole.User &&
      (!parent ||
        message.content.some(
          (part) =>
            part.type === ContentKind.Text &&
            (Object.values(planningModes).some((mode) => part.text.startsWith(mode)) ||
              part.text === f.pathRequest),
        )),
  );
  const user = request.prompt[start];
  if (user?.role !== MessageRole.User) return undefined;
  const input = user.content
    .flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
    .join("\n");
  const [marker, file] = input.split("\n");
  if (marker === prometheusPatchCase && file !== undefined) return patching(request, start, file);
  const mode = Object.entries(planningModes).find(([, text]) => input.includes(text))?.[0];
  if (
    mode === undefined &&
    ![f.parent, f.child, f.pathRequest, f.savedPlan, f.inlinePlan, f.advice, f.blocker].some(
      (text) => input.includes(text),
    )
  )
    return undefined;
  if (agent === undefined) return answer("No native agent ID on the planning fixture request");

  const interview = mode === "interview" || mode === "reask";
  const inlineReview = request.prompt.some(
    (message) => message.role === MessageRole.System && message.content.includes(f.inlinePlan),
  );
  switch (agent) {
    case f.metis:
      return answer(input.startsWith(f.preflight) ? f.advice + "\n" : f.advice);
    case f.momus:
      if (input === f.savedPlan)
        return answer(inlineReview ? "Saved reviews must retain stock Momus" : f.pathReview);
      if (!inlineReview) return answer("Momus did not receive inline review instructions");
      if (mode === "quoted") return answer(f.quoted);
      if (interview)
        return answer(
          input.includes(f.interviewDraft) && input.includes(f.choice)
            ? f.interviewApproval
            : "Momus received no interview answers",
        );
      if (input.includes(f.revised))
        return answer(mode === "second" ? f.secondRejection : f.approval);
      if (input.includes(f.draft)) return answer("[REJECT] " + f.blocker);
      return answer("Momus received no proposal to review");
    case NativeAgentName.Plan:
      return answer(f.standalone);
    case "fathos": {
      const tools = (request.tools ?? []).map(({ name }) => name);
      const blocked = tools.filter((name) => blockedTools.has(name));
      if (blocked.length > 0)
        return answer("Unexpected writable or handoff tools: " + blocked.join(", "));
      if (!tools.includes(NativeTool.Read))
        return answer("Read tool not available: " + tools.join(", "));
      if (input.includes(f.blocker)) return answer(f.revised);
      if (interview && !input.includes(f.choice))
        return answer([f.questions, f.question].join("\n"));
      if (interview)
        return answer(mode === "reask" ? [f.questions, f.followUp].join("\n") : f.interviewDraft);
      if (input.includes(f.advice)) return answer(f.draft);
      return answer(f.standalone);
    }
    default:
      break;
  }

  const outputs = (tool: string) =>
    request.prompt
      .slice(start + 1)
      .flatMap((message) => (message.role === MessageRole.Tool ? message.content : []))
      .flatMap((part) =>
        part.type === ContentKind.ToolResult && part.toolName === tool
          ? [JSON.stringify(part.output)]
          : [],
      );
  const results = outputs("task");
  const [answers] = outputs("question");
  const [first] = results;
  const plan = { agent: "Plan", prompt: f.child };
  const consult = { agent: f.metis, prompt: [f.preflight, input].join("\n") };
  const review = { agent: f.momus, prompt: [f.inlinePlan, f.decoy].join("\n") };
  if (input.includes(f.pathRequest)) {
    if (first === undefined) return task({ agent: f.momus, prompt: f.savedPlan }, "saved-review");
    return answer(first.includes(f.pathReview) ? f.pathReview : "Saved plan review failed");
  }
  if (agent === NativeAgentName.Build) {
    if (first === undefined) return task({ ...plan, agent: NativeAgentName.Plan }, "build-plan");
    return answer(
      first.includes(f.standalone) ? f.standalone : "Parent received no standalone plan",
    );
  }
  // The model intentionally never forwards findings, a current draft, or blockers.
  const stages =
    mode === "skip"
      ? [{ ...plan, agent: "2|pL\u200BaN" }]
      : mode === "background"
        ? [{ ...consult, background: true }]
        : mode === "standalone"
          ? [{ agent: f.metis, prompt: f.child }, plan]
          : interview
            ? [consult, plan, { agent: "fathos", prompt: "The user answered: " + answers }, review]
            : [consult, plan, review, { agent: "fathos", prompt: f.revise }, review];
  const next = stages[results.length];
  if (results.some((result) => result.includes("Plan not approved"))) return answer("Review ended");
  if (interview && results.length === 2 && answers === undefined)
    return ask(["planning", mode, "question"].join("-"));
  if (next !== undefined) return task(next, ["planning", mode, results.length].join("-"));
  const last = results.at(-1);
  return answer(
    last?.includes(f.approval) === true ? [f.revised, f.approval].join("\n") : "Planning ended",
  );
}
