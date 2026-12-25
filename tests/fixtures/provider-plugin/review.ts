import { ContentKind, LegacyTool, MessageRole } from "../../../src/enums.js";
import { answer, gptModel, type Script, testModel } from "../scripted-provider.js";
import { call } from "./planning.js";

const { providerID } = testModel;
/** Model IDs OmO takes for the two families no other case needs a model of. */
export const familyModelIDs = { gemini: "gemini-scripted", glm: "glm-scripted" } as const;
/** One model for each ultrawork text OmO gives Sisyphus. */
export const reviewModels = [
  testModel,
  gptModel,
  { providerID, id: familyModelIDs.gemini },
  { providerID, id: familyModelIDs.glm },
] as const;

export const reviewFixture = {
  parent: "Review case: hand the finished change to a reviewer.",
  child: "Review case: the review itself.",
  unnamed: "No reviewer gate that names a reviewer reached this request.",
} as const;

/** The reviewer gate of OmO's ultrawork text, up to the next heading. */
const reviewerGate = /^#{2,3} reviewer gate\b[^\n]*\n(?:(?!#)[^\n]*\n)*/im;
/** The `task` argument that decides who reviews; the first one in the gate is the call it asks for. */
const reviewer = /\b(subagent_type|category)="([^"]+)"/;

/** Does what the gate in its request says: it starts the reviewer the gate names, and no other. */
export function reviewScript(
  request: Parameters<Script>[0],
): Awaited<ReturnType<Script>> | undefined {
  const user = request.prompt.findLast((message) => message.role === MessageRole.User);
  const input =
    user?.role === MessageRole.User
      ? user.content.flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
      : [];
  if (input.some((text) => text.includes(reviewFixture.child))) return answer("Reviewed");
  if (!input.some((text) => text.includes(reviewFixture.parent))) return undefined;
  if (request.prompt.some((message) => message.role === MessageRole.Tool))
    return answer("The review came back");
  const system = request.prompt
    .flatMap((message) => (message.role === MessageRole.System ? [message.content] : []))
    .join("\n");
  const [, target, name] = reviewer.exec(reviewerGate.exec(system)?.[0] ?? "") ?? [];
  if (target === undefined) return answer(reviewFixture.unnamed);
  return call(
    LegacyTool.Task,
    {
      description: "Review the finished change",
      prompt: reviewFixture.child,
      [target]: name,
      run_in_background: false,
      load_skills: [],
    },
    "review-gate",
  );
}
