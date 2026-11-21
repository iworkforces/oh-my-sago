import { reminderBlock } from "../session/messages.js";

/** A header line of OmO's background task notice, such as `[BACKGROUND TASK RESULT READY]`. */
const noticeHeader = /^\[(?:ALL )?BACKGROUND TASKS? [^\]\n]+\]$/m;
/** The header line of OmO's last notice to a parent, sent once none of its tasks still runs. */
const lastNoticeHeader = /^\[ALL BACKGROUND TASKS (?:COMPLETE|FINISHED[^\]\n]*)\]$/m;
/** A header line of a notice OmO wants the parent to answer: its last one, or a task's failure. */
const replyHeader =
  /^\[(?:ALL BACKGROUND TASKS (?:COMPLETE|FINISHED[^\]\n]*)|BACKGROUND TASK (?:ERROR|CANCELLED|INTERRUPTED))\]$/m;
/** The header line of OmO's notices that it runs a task again, in a new session. */
const rerunHeader = /^\[BACKGROUND TASK RETRY(?:ING| SESSION READY)\]$/m;
/** OmO's title for a background task's session: `[category] description (@agent subagent)`. */
const taskTitle = /^(.+) \(@[^()\n]+ subagent\)$/;
const taskCategory = /^\[[^\]\n]*\] (.+)$/;
/** A task the summary in OmO's last notice lists: `- \`bg_id\`: description [STATUS]`. */
const listedTask = /^- `([^`\n]+)`: (.+)$/gm;
/** The task a notice of one task names: `**ID:** \`bg_id\`` and `**Description:** description`. */
const noticeTaskID = /^\*\*ID:\*\* `([^`\n]+)`/m;
const noticeTaskDescription = /^\*\*Description:\*\* (.+)$/m;
/** A title stem naming no description, which OmO's notices then name by the task's id. */
const nameless = /^(?:\[[^\]\n]*\])?\s*$/;
const retryHeader = /^\[BACKGROUND TASK RETRY SESSION READY\]$/m;
const retryTask = /^\*\*ID:\*\* `([^`\n]+)`$/m;
const retrySession = /^\*\*Retry session:\*\* `([^`\n]+)`$/m;

export function isNotice(text: string): boolean {
  return noticeHeader.test(text);
}

export function isLastNotice(text: string): boolean {
  return lastNoticeHeader.test(text);
}

/** Whether a prompt carries a notice OmO wants answered, as OmO decides whether to wake for it. */
export function awaitsReply(text: string): boolean {
  return replyHeader.test(text);
}

/**
 * The notices a prompt consists of, each one `<system-reminder>` block, which OmO joins with blank
 * lines; `undefined` when the prompt holds anything else.
 */
export function noticeBlocks(text: string): string[] | undefined {
  const blocks = text.match(reminderBlock);
  if (blocks === null || text.replace(reminderBlock, "").trim() !== "") return undefined;
  return blocks.every(isNotice) ? blocks : undefined;
}

/** The retry sessions OmO's notices in a prompt name, with the task each runs again. */
export function retrySessions(text: string): { sessionID: string; taskID: string }[] {
  return (text.match(reminderBlock) ?? []).flatMap((block) => {
    const taskID = retryHeader.test(block) ? retryTask.exec(block)?.[1] : undefined;
    const sessionID = retrySession.exec(block)?.[1];
    return taskID === undefined || sessionID === undefined ? [] : [{ sessionID, taskID }];
  });
}

interface NoticeTask {
  readonly id: string | undefined;
  /** The task's description, which the last notice's summary follows with a status. */
  readonly named: string | undefined;
}

/** The tasks OmO's notices name, each one `<system-reminder>` block. */
function noticeTasks(text: string): NoticeTask[] {
  return (text.match(reminderBlock) ?? [text]).flatMap((block) => {
    const listed = [...block.matchAll(listedTask)].map(([, id, named]) => ({ id, named }));
    const id = noticeTaskID.exec(block)?.[1];
    const named = noticeTaskDescription.exec(block)?.[1];
    return id === undefined && named === undefined ? listed : [...listed, { id, named }];
  });
}

/** The tasks OmO's notices in a prompt report done, which OmO starts no session for anymore. */
export function finishedTasks(text: string): string[] {
  return (text.match(reminderBlock) ?? []).flatMap((block) =>
    isNotice(block) && !rerunHeader.test(block)
      ? noticeTasks(block).flatMap(({ id }) => (id === undefined ? [] : [id]))
      : [],
  );
}

/**
 * The titles OmO may give the session of a task it launched with this agent, description and
 * category; a task the model left undescribed is titled by its agent.
 */
export function taskTitles(
  agent: string,
  description: string,
  category: string | undefined,
): string[] {
  const prefix = category === undefined || category === "" ? "" : `[${category}] `;
  return [description, `${agent} background task`].map(
    (named) => `${prefix}${named} (@${agent} subagent)`,
  );
}

/**
 * Whether a notice may concern the background task of a session with this title, running one of
 * these tasks if OmO reported which. OmO names a task in its notices by its id and description,
 * which also titles the task's session. A session of unknown tasks goes by its description, or
 * with any notice if its title names none, but never with the tasks OmO reported others run.
 */
export function concerns(
  notice: string,
  title: string | undefined,
  taskIDs: ReadonlySet<string> | undefined,
  others: ReadonlySet<string>,
): boolean {
  const tasks = noticeTasks(notice);
  if (taskIDs !== undefined) return tasks.some(({ id }) => id !== undefined && taskIDs.has(id));
  const open = tasks.filter(({ id }) => id === undefined || !others.has(id));
  const stem = title === undefined ? undefined : taskTitle.exec(title)?.[1];
  if (stem === undefined || nameless.test(stem)) return tasks.length === 0 || open.length > 0;
  const uncategorized = taskCategory.exec(stem)?.[1];
  const descriptions = uncategorized === undefined ? [stem] : [stem, uncategorized];
  return open.some(
    ({ named }) =>
      named !== undefined &&
      descriptions.some(
        (description) => named === description || named.startsWith(`${description} [`),
      ),
  );
}
