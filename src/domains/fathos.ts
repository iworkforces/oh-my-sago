// allow: SIZE_OK — The native hooks share one turn lifecycle and in-flight call identity.
import type { Config } from "@opencode-ai/sdk";
import { Agent, type Plugin } from "@opencode/plugin";
import type { AgentEditor } from "@opencode/plugin/promise/agent";
import { Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool";
import { z } from "zod";
import { taskPrompt } from "../client/notices.js";
import {
  AgentMode,
  ContentKind,
  LegacyTool,
  MessageRole,
  NativeAgentName,
  OmoAgentName,
  PermissionEffect,
  PlanStep,
  RecordType,
} from "../enums.js";
import { NativeSessionHook, NativeToolHook } from "../hooks.js";
import { type NativePermission, placeGlobal } from "./permissions.js";
import { errorMessage } from "./value.js";
import {
  advancePlan,
  type ChildRequest,
  completedChild,
  draftHandoff,
  fathos,
  handoffPrompt,
  type Handoff,
  inlinePlan,
  inlineReview,
  interviewMarker,
  managedContinuation,
  markedPreflight,
  markedReview,
  PlanningAgentLabel,
  type PlanStage,
  preflightMarker,
  type SessionID,
  watchPlanEnd,
} from "./fathos-plan.js";

export { fathos } from "./fathos-plan.js";
const readActions = [LegacyTool.Read, LegacyTool.Glob, LegacyTool.Grep, LegacyTool.List] as const;
const readTools = new Set<string>(readActions);
const toolHookError = "error" satisfies ToolHooks[typeof NativeToolHook.ExecuteAfter]["status"];
const planningTask = z.looseObject({
  category: z.string().optional(),
  subagent_type: z.string().optional(),
  prompt: z.string().optional(),
  task_id: z.string().optional(),
  run_in_background: z.boolean().optional(),
});

// OmO also accepts agent-picker list prefixes, wrapper quotes and invisible separators.
function agentKey(name: string): string {
  return name
    .replace(/[\u200B-\u200D\uFEFF]/gu, "")
    .replace(/^\d+\|/, "")
    .replace(/^[\\/"']+|[\\/"']+$/g, "")
    .trim()
    .toLowerCase();
}
const fathosSystem = [
  "You are Fathos, the read-only planning consultant for Sisyphus.",
  "Start from the findings in Sisyphus's requests and treat them as established. Read the code, tests, and constraints only to fill gaps or to confirm a claim your plan depends on. Cite the paths that support your design choices and settle every question the repository can answer.",
  "Use any Metis findings supplied by Sisyphus to resolve scope, risks, and verification gaps. On revision, address each supplied Momus blocker or explain exactly why it cannot be resolved.",
  "Before your first draft, interview the user the way Prometheus does, through Sisyphus. Put each candidate question through two filters: if the repository or Sisyphus's findings can answer it, answer it yourself; if the stated intent and a defensible default settle it, adopt that default and list it as an assumption. An owner decision always stays a question, even when a default exists: anything irreversible, destructive, or safety-critical, or a cross-cutting choice the user lives with, such as public configuration, packaging, an external dependency or pinned version, data or schema shape, paid-service spend, expected scale, or audience and compliance limits.",
  "Settle budget, mandated stack, scale, audience, and test strategy once each from the evidence, with a default, or with a question. If the user asked to be questioned, ask every question that survives. If the outcome itself is unclear, ask nothing and list the best-practice defaults you adopted. If you can't tell which applies, ask exactly one question.",
  `To ask, reply with only ${interviewMarker} on the first line, then one to three narrow questions and no plan. For each, say what you checked and why it didn't settle the matter, which part of the plan depends on the answer, and two to four options with your recommendation first; a skipped question takes that recommendation. After the interview or on a revision, don't ask again, and record each answer as a decision in the plan.`,
  "Return one implementation plan Sisyphus can execute as written. Identify each task's dependencies and why they matter, group independent tasks into parallel waves, and name the critical path.",
  "For each task, state the kind of work, affected paths, what must stay unchanged, acceptance criteria, and the verification and evidence needed for its risk. Recommend categories and skills only from those named in the request; otherwise leave that choice to Sisyphus.",
  "State assumptions and remaining risks.",
  "Do not edit files, run commands, delegate other work, start implementation, or switch the parent session's mode.",
].join("\n");

function roleIDs(configured: Config["agent"], role: OmoAgentName): readonly string[] {
  const canonical = configured?.[role];
  if (canonical?.["hidden"] !== true) return [role];
  // OmO creates the canonical hidden alias by shallow-copying its (possibly renamed) entry.
  const keys = Object.keys(canonical).filter((key) => key !== "hidden");
  const aliases = Object.entries(configured ?? {}).filter(
    ([, definition]) =>
      definition !== undefined &&
      definition["hidden"] !== true &&
      keys.length === Object.keys(definition).filter((key) => key !== "hidden").length &&
      keys.every((key) => Object.hasOwn(definition, key) && definition[key] === canonical[key]),
  );
  return aliases.length === 1 && aliases[0] !== undefined ? [role, aliases[0][0]] : [role];
}

export interface FathosCollaborators {
  readonly metis: string | undefined;
  readonly momus: string | undefined;
}

export function fathosCollaborators(
  editor: AgentEditor,
  configured: Config["agent"],
): FathosCollaborators {
  const callable = (role: OmoAgentName) =>
    roleIDs(configured, role).find((id) => {
      const agent = editor.get(id);
      return (
        agent?.hidden !== true &&
        (agent?.mode === AgentMode.Subagent || agent?.mode === AgentMode.All)
      );
    });
  const metis = callable(OmoAgentName.Metis);
  const momus = callable(OmoAgentName.Momus);
  return { metis, momus };
}

export function addFathos(editor: AgentEditor, global: readonly NativePermission[]): boolean {
  if (editor.get(OmoAgentName.Sisyphus) === undefined || editor.get(fathos) !== undefined)
    return false;
  editor.update(fathos, (agent) => {
    agent.name = Agent.Name.make(PlanningAgentLabel.Fathos);
    agent.mode = AgentMode.Subagent;
    agent.description =
      "Read-only planning consultant for design decisions and implementation plans.";
    agent.system = fathosSystem;
    // Keep the host's resource-specific read rules, including .env protection. The global rules
    // go among them like an agent's own: they never override a rule for the same action.
    const { head, tail } = placeGlobal(
      [
        { action: "*", resource: "*", effect: PermissionEffect.Deny },
        ...readActions.map((action) => ({ action, resource: "*", effect: PermissionEffect.Allow })),
        ...agent.permissions.filter(({ action }) => action !== "*"),
      ],
      global,
    );
    agent.permissions = [...head, ...tail];
  });
  return true;
}

type Before = ToolHooks[typeof NativeToolHook.ExecuteBefore];
type Turn = { readonly started: number; stage?: PlanStage };
interface Running extends Pick<Before, "id" | "messageID"> {
  readonly started: number;
  request?: ChildRequest | undefined;
}

export async function registerFathosHooks(
  context: Plugin.Context,
  configured: Config["agent"],
  state: () => {
    readonly enabled: boolean;
    readonly collaborators: FathosCollaborators | undefined;
  },
): Promise<() => Promise<void>> {
  await using scope = new AsyncDisposableStack();
  const callers = new Set(roleIDs(configured, OmoAgentName.Sisyphus));
  const roles = {
    metis: roleIDs(configured, OmoAgentName.Metis).map(agentKey),
    momus: roleIDs(configured, OmoAgentName.Momus).map(agentKey),
  };
  const turns = new Map<SessionID, Turn>();
  const running = new Map<SessionID, Running>();
  const reject = (reason: string) => new ToolError({ message: "Plan not approved: " + reason });
  const clear = (id: SessionID) => {
    turns.delete(id);
    // Drop draft content on a new prompt, but hold the lock until the old tool settles.
    const call = running.get(id);
    if (call !== undefined) call.request = undefined;
  };
  const onPrompt = await context.session.hook(NativeSessionHook.Prompt, ({ sessionID }) => {
    clear(sessionID);
  });
  scope.defer(onPrompt.dispose);
  scope.defer(
    watchPlanEnd(context, (id, ended) => {
      if ((turns.get(id)?.started ?? Infinity) <= ended) clear(id);
      if ((running.get(id)?.started ?? Infinity) <= ended) running.delete(id);
    }),
  );
  scope.defer(() => {
    turns.clear();
    running.clear();
  });

  const onContext = await context.session.hook(NativeSessionHook.Context, async (event) => {
    const { enabled, collaborators } = state();
    if (!enabled) return;
    if (event.agent === fathos) {
      // OmO makes some tools available via session rules, which take precedence over agent rules.
      event.tools = Object.fromEntries(
        Object.entries(event.tools).filter(([name]) => readTools.has(name)),
      );
    }
    const metis = collaborators?.metis;
    const momus = collaborators?.momus;
    if (callers.has(event.agent) && event.tools[LegacyTool.Task] !== undefined) {
      const text =
        metis === undefined || momus === undefined
          ? `Managed planning requires Metis and Momus. ${metis === undefined ? PlanningAgentLabel.Metis : PlanningAgentLabel.Momus} is unavailable; report the limitation rather than using an unreviewed fallback.`
          : [
              "Use managed planning for explicit requests for a plan or genuinely undecided implementation. Skip routine work. A planning-only request does not authorize implementation, even after approval.",
              "For this workflow only, override generic delegation, continuation and file-only review instructions. Make fresh synchronous sibling task calls: omit category and task_id, and set run_in_background=false.",
              `First call subagent_type=${JSON.stringify(metis)}. Put exactly ${preflightMarker} on the first line and include any relevant constraints.`,
              `Then call subagent_type="${fathos}" for the draft. In its prompt, give what you have already established, such as the relevant paths, facts, and constraints, so Fathos does not have to find them again.`,
              "If Fathos has questions for the user, ask them with the question tool in this turn, then make one more fresh Fathos call whose prompt carries the answers. If you cannot ask, say so in that prompt and Fathos takes its recommended options.",
              `Next call subagent_type=${JSON.stringify(momus)} and start its prompt with "${inlinePlan}". The runtime forwards advice, your earlier Fathos prompts, the interview, the current draft, and blockers, so do not copy them.`,
              "If Momus rejects the first draft, request one fresh Fathos revision and one fresh inline Momus review. Report approval only if the managed result says Plan approved for that draft. On Plan not approved, report the limitation.",
            ].join("\n");
      event.system.push({ type: ContentKind.Text, text });
      return;
    }
    if (event.agent !== momus) return;
    const latest = event.messages
      .findLast(({ role }) => role === MessageRole.User)
      ?.content.flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
      .join("\n");
    if (latest === undefined || !markedReview(latest)) return;
    const { parentID } = await context.session.get({ sessionID: event.sessionID });
    const request = parentID === undefined ? undefined : running.get(parentID)?.request;
    if (request?.handoff.step !== PlanStep.Review || request.prompt !== latest) return;
    // The pinned host puts the agent prompt first, followed by repository instructions.
    event.system = [{ type: ContentKind.Text, text: inlineReview }, ...event.system.slice(1)];
  });
  scope.defer(onContext.dispose);

  const before = await context.tool.hook(NativeToolHook.ExecuteBefore, async (event) => {
    const { enabled, collaborators } = state();
    if (!enabled) return;
    if (event.agent === fathos && !readTools.has(event.tool))
      throw new ToolError({ message: "Fathos can only use read-only workspace tools." });
    if (event.tool !== LegacyTool.Task || !callers.has(event.agent)) return;
    const parsed = planningTask.safeParse(event.input);
    if (!parsed.success || (parsed.data.category ?? "") !== "") return;
    const args = parsed.data;
    const target = agentKey(args.subagent_type ?? "");
    const prompt = args.prompt ?? "";
    const taskID = args.task_id?.trim() ?? "";
    const { sessionID: id } = event;
    const step =
      target === NativeAgentName.Plan || target === fathos
        ? PlanStep.Draft
        : roles.metis.includes(target) && markedPreflight(prompt)
          ? PlanStep.Preflight
          : roles.momus.includes(target) && markedReview(prompt)
            ? PlanStep.Review
            : undefined;
    if (step === undefined) {
      const resume = { taskID, parentID: id, prompt, ...roles };
      if (await managedContinuation(context, resume))
        throw reject("Managed planning tasks cannot be resumed; start a fresh task.");
      return;
    }
    if (taskID !== "" || args.run_in_background === true)
      throw reject("Use a fresh synchronous planning task: no task_id or background execution.");
    const metis = collaborators?.metis;
    const momus = collaborators?.momus;
    if (metis === undefined || momus === undefined)
      throw reject(
        (metis === undefined ? PlanningAgentLabel.Metis : PlanningAgentLabel.Momus) +
          " is unavailable.",
      );
    if (running.has(id)) throw reject("Another managed planning step is still running.");
    const turn: Turn = turns.get(id) ?? { started: Date.now() };
    const stage = turn.stage;
    if (stage?.step === PlanStep.Closed) throw reject("The workflow is closed for this user turn.");
    const expected = stage?.step ?? PlanStep.Preflight;
    if (step !== expected)
      throw reject(`Managed planning is out of order: expected ${expected} before ${step}.`);
    const call: Running = { id: event.id, messageID: event.messageID, started: Date.now() };
    turns.set(id, turn);
    running.set(id, call);
    try {
      let handoff: Handoff;
      if (stage === undefined) {
        const records = await context.session.context({ sessionID: id });
        const goal = records.findLast((record) => record.type === RecordType.User)?.text;
        if (goal === undefined || goal.trim() === "") throw reject("The user goal is missing.");
        const extra = prompt.slice(preflightMarker.length).trim();
        const brief = extra === "" || extra === goal.trim() ? goal : [goal, extra].join("\n\n");
        handoff = { step: PlanStep.Preflight, brief };
      } else handoff = stage.step === PlanStep.Draft ? draftHandoff(stage, prompt) : stage;
      if (turns.get(id) !== turn) throw reject("The parent turn changed before dispatch.");
      const agentsByStep = {
        [PlanStep.Preflight]: metis,
        [PlanStep.Draft]: fathos,
        [PlanStep.Review]: momus,
      } satisfies Record<Handoff["step"], string>;
      const agent = agentsByStep[step];
      call.request = { handoff, agent, prompt: taskPrompt(handoffPrompt(handoff)) };
      event.input = {
        ...args,
        category: "",
        task_id: "",
        subagent_type: agent,
        prompt: call.request.prompt,
        run_in_background: false,
      };
    } catch (error) {
      if (running.get(id) === call) running.delete(id);
      if (turns.get(id) === turn) turn.stage = { step: PlanStep.Closed };
      throw error instanceof ToolError
        ? error
        : reject("Could not dispatch: " + errorMessage(error));
    }
  });
  scope.defer(before.dispose);

  const after = await context.tool.hook(NativeToolHook.ExecuteAfter, async (event) => {
    const { sessionID: id } = event;
    const call = running.get(id);
    if (
      event.tool !== LegacyTool.Task ||
      call?.id !== event.id ||
      call.messageID !== event.messageID
    )
      return;
    const turn = turns.get(id);
    const request = call.request;
    try {
      if (event.status === toolHookError)
        throw reject("Planning task failed: " + event.error.message);
      if (turn === undefined || request === undefined) throw reject("The parent turn changed.");
      const child = await completedChild(context, {
        parentID: id,
        started: call.started,
        output: event.result.output,
        request,
      });
      if (turns.get(id) !== turn) throw reject("The parent turn changed.");
      if (child === undefined)
        throw reject(`No verified fresh ${request.agent} result for this planning step.`);
      const { stage, output } = advancePlan(request.handoff, child);
      turn.stage = stage;
      event.result = { ...event.result, output, content: output };
    } catch (error) {
      if (turn !== undefined && turns.get(id) === turn) turn.stage = { step: PlanStep.Closed };
      const failure =
        error instanceof ToolError ? error : reject("Could not verify: " + errorMessage(error));
      if (event.status === toolHookError) throw failure;
      event.result = { ...event.result, output: failure.message, content: failure.message };
    } finally {
      if (running.get(id) === call) running.delete(id);
    }
  });
  scope.defer(after.dispose);
  const owned = scope.move();
  return () => owned.disposeAsync();
}
