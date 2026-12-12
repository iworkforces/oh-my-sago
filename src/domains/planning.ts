import type { Config } from "@opencode-ai/sdk";
import type { Plugin } from "@opencode/plugin";
import type { AgentEditor } from "@opencode/plugin/promise/agent";
import { AgentMode, ContentKind, LegacyTool, OmoAgentName } from "../enums.js";
import { NativeSessionHook } from "../hooks.js";

const planDirectory = ".omo/plans";

/** The ids a request of OmO's `role` agent carries: its own, and the name OmO renamed it to. */
export function roleIDs(configured: Config["agent"], role: OmoAgentName): readonly string[] {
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

export interface PlanningCollaborators {
  readonly metis: string | undefined;
  readonly momus: string | undefined;
}

/** The ids Sisyphus calls to consult and review, or nothing while OmO's Sisyphus is not registered. */
export function planningCollaborators(
  editor: AgentEditor,
  configured: Config["agent"],
): PlanningCollaborators | undefined {
  if (editor.get(OmoAgentName.Sisyphus) === undefined) return undefined;
  const callable = (role: OmoAgentName) =>
    roleIDs(configured, role).find((id) => {
      const agent = editor.get(id);
      return (
        agent?.hidden !== true &&
        (agent?.mode === AgentMode.Subagent || agent?.mode === AgentMode.All)
      );
    });
  return { metis: callable(OmoAgentName.Metis), momus: callable(OmoAgentName.Momus) };
}

function workflow(metis: string, momus: string): string {
  return [
    "Use this planning workflow for explicit requests for a plan or genuinely undecided implementation. Skip routine work. A planning-only request does not authorize implementation, even after approval.",
    "For this workflow only, override generic delegation and continuation instructions: you write the plan yourself, so do not hand the draft to Prometheus or the plan agent, and make fresh synchronous task calls (omit category and task_id, and set run_in_background=false).",
    `1. Consult: call subagent_type=${JSON.stringify(metis)} with the user's goal and constraints and what you have already established, such as the relevant paths and facts, so Metis does not have to find them again.`,
    "2. Interview: before you write, put each open question through two filters. If the repository or Metis's findings can answer it, answer it yourself. If the stated intent and a defensible default settle it, adopt the default and list it as an assumption. An owner decision stays a question even when a default exists: anything irreversible, destructive, or safety-critical, or a cross-cutting choice the user lives with, such as public configuration, packaging, an external dependency or pinned version, data or schema shape, paid-service spend, expected scale, or audience and compliance limits. Settle budget, mandated stack, scale, audience, and test strategy once each, from the evidence, with a default, or with a question. If the user asked to be questioned, ask every question that survives; if the outcome itself is unclear, ask nothing and list the best-practice defaults you adopted; if you can't tell which applies, ask exactly one question. Ask with the question tool in this turn: one to three narrow questions, each with what you checked and why it didn't settle the matter, which part of the plan depends on the answer, and two to four options with your recommendation first. A skipped question takes that recommendation. If you cannot ask, take the recommended options and say so in the plan. Interview once, and record each answer as a decision in the plan.",
    `3. Write: write the plan yourself with your file tools to ${planDirectory}/<short-kebab-name>.md. Open with the goal and constraints, the interview decisions, and assumptions and remaining risks. Then add a "## TODOs" section that lists each task as a top-level checkbox starting with a bare number and a dot ("- [ ] 1. Title"), so OmO's progress counter reads it. Under each task give its dependencies and why they matter, kind of work, affected paths, and what must stay unchanged, with nested checkboxes for its acceptance criteria and its QA scenarios. Every task needs at least one QA scenario that names the tool, the concrete steps, the expected result, and the evidence to capture, because Momus rejects tasks whose scenarios are missing or vague; add a failure or edge case where the task's risk calls for it. Group independent tasks into parallel waves and name the critical path. Cite the paths that support your design choices, and only paths and line numbers you have checked, because Momus verifies them. Do not start implementation.`,
    `4. Review: call subagent_type=${JSON.stringify(momus)} with the plan's file path as the whole prompt.`,
    "5. If Momus replies [REJECT], revise the same file once to resolve each blocker, or to explain exactly why one cannot be resolved, then request one more fresh review. Report approval only when Momus replies [OKAY] for the file you wrote. If Momus rejects the revision or gives no verdict, report that the plan is not approved and why.",
  ].join("\n");
}

export async function registerPlanning(
  context: Plugin.Context,
  configured: Config["agent"],
  state: () => PlanningCollaborators | undefined,
): Promise<() => Promise<void>> {
  const callers = new Set(roleIDs(configured, OmoAgentName.Sisyphus));
  const onContext = await context.session.hook(NativeSessionHook.Context, (event) => {
    const collaborators = state();
    if (
      collaborators === undefined ||
      !callers.has(event.agent) ||
      event.tools[LegacyTool.Task] === undefined
    )
      return;
    const { metis, momus } = collaborators;
    const text =
      metis === undefined || momus === undefined
        ? `For explicit requests for a plan or genuinely undecided implementation, the planning workflow needs Metis to consult and Momus to review. ${metis === undefined ? "Metis" : "Momus"} is unavailable: report that limitation rather than using an unreviewed fallback. Routine work is unaffected.`
        : workflow(metis, momus);
    event.system.push({ type: ContentKind.Text, text });
  });
  return onContext.dispose;
}
