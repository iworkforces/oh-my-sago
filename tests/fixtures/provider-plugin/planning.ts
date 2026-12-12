import { ContentKind, MessageRole, NativeAgentName, NativeTool } from "../../../src/enums.js";
import { answer, type Script } from "../scripted-provider.js";

export const planningAgentHeader = "x-omsago-planning-agent";

const question = "Should duplicate job keys be quarantined or merged before readers switch?";
const blocker = "Specify what happens when the backfill finds a duplicate job key.";

export const planningFixture = {
  sisyphus: "Sago",
  metis: "Metis - Plan Consultant",
  momus: "Momus - Plan Critic",
  parent: "Help me plan a safe migration for the queue index.",
  constraint: "Keep reads online and leave the existing job keys intact.",
  question,
  choice: "Quarantine for review",
  advice: `The queue index contains duplicate job keys.\nThe replica lags by two minutes.\n\n## Questions for User\n1. ${question}`,
  draft: "Backfill the queue index before switching readers.",
  revised: "Quarantine duplicate job keys before switching readers.",
  rejection: `[REJECT] ${blocker}`,
  approval: "[OKAY] The plan is executable.",
  approved: "The plan is saved and Momus approved it.",
  unguided: "No planning workflow reached this agent.",
  unavailable: "Planning is unavailable without Momus.",
  plans: {
    interview: ".omo/plans/queue-index-interview.md",
    revision: ".omo/plans/queue-index-revision.md",
  },
} as const;

export const planningModes = {
  interview: "Queue planning case: interview.",
  revision: "Queue planning case: reviewed revision.",
  build: "Queue planning case: native build agent.",
  unavailable: "Queue planning case: unavailable review.",
} as const;

/** A prompt line whose next line names the file the scripted reply adds with the native `patch`. */
export const prometheusPatchCase = "Prometheus patch case:";

const f = planningFixture;

export function call(
  toolName: string,
  input: unknown,
  toolCallId: string,
): Awaited<ReturnType<Script>> {
  return {
    ...answer(""),
    content: [{ type: ContentKind.ToolCall, toolCallId, toolName, input: JSON.stringify(input) }],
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
            Object.values(planningModes).some((mode) => part.text.startsWith(mode)),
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
    ![f.parent, ...Object.values(f.plans)].some((text) => input.includes(text))
  )
    return undefined;
  if (agent === undefined) return answer("No native agent ID on the planning fixture request");

  const outputs = (tool: string) =>
    request.prompt
      .slice(start + 1)
      .flatMap((message) => (message.role === MessageRole.Tool ? message.content : []))
      .flatMap((part) =>
        part.type === ContentKind.ToolResult && part.toolName === tool
          ? [JSON.stringify(part.output)]
          : [],
      );
  if (agent === f.metis) return answer(f.advice);
  if (agent === f.momus) {
    // Momus reads the plan file named by its prompt and rules on what the file holds.
    const [plan] = outputs(NativeTool.Read);
    if (plan === undefined)
      return call(NativeTool.Read, { path: input.split("\n")[0] }, "momus-read");
    if (plan.includes(f.choice) || plan.includes(f.revised)) return answer(f.approval);
    return answer(plan.includes(f.draft) ? f.rejection : "Momus read no plan");
  }

  // Only the planning workflow names Metis and Momus by the ids the task tool takes.
  const system = request.prompt
    .flatMap((message) => (message.role === MessageRole.System ? [message.content] : []))
    .join("\n");
  const ids = [f.metis, f.momus];
  const named = ids.filter((id) => system.includes(`subagent_type=${JSON.stringify(id)}`));
  const guided = named.length === ids.length;
  const leaked = named.length > 0;
  if (agent === NativeAgentName.Build)
    return answer(leaked ? "Build received the planning workflow" : f.unguided);
  if (mode === "unavailable")
    return answer(leaked ? "The workflow reached a setup without Momus" : f.unavailable);
  if (!guided) return answer("Sisyphus received no planning workflow");

  const tasks = outputs("task");
  const [answers] = outputs("question");
  const done = tasks.length + outputs(NativeTool.Write).length + (answers === undefined ? 0 : 1);
  const plan = mode === "interview" ? f.plans.interview : f.plans.revision;
  const consult = (id: string) =>
    call(
      "task",
      {
        description: "Consult Metis before planning",
        prompt: input,
        subagent_type: f.metis,
        run_in_background: false,
        load_skills: [],
      },
      id,
    );
  const review = (id: string) =>
    call(
      "task",
      {
        description: "Have Momus review the plan",
        prompt: plan,
        subagent_type: f.momus,
        run_in_background: false,
        load_skills: [],
      },
      id,
    );
  const ask = (id: string) =>
    call(
      "question",
      {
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
      },
      id,
    );
  const write = (content: string) => (id: string) =>
    call(NativeTool.Write, { path: plan, content }, id);
  const steps =
    mode === "interview"
      ? [consult, ask, write([f.draft, "Decision: " + answers].join("\n")), review]
      : [consult, write(f.draft), review, write(f.revised), review];
  const next = steps[done];
  if (next !== undefined) return next(["planning", mode, done].join("-"));
  return answer(
    tasks.at(-1)?.includes(f.approval) === true ? f.approved : "Planning ended without approval",
  );
}
