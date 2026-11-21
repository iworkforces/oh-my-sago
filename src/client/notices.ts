import { reminderBlock } from "../session/messages.js";

/** A header line of OmO's background task notice, such as `[BACKGROUND TASK RESULT READY]`. */
const noticeHeader = /^\[(?:ALL )?BACKGROUND TASKS? [^\]\n]+\]$/m;
/** The header line of OmO's last notice to a parent, sent once none of its tasks still runs. */
const lastNoticeHeader = /^\[ALL BACKGROUND TASKS (?:COMPLETE|FINISHED[^\]\n]*)\]$/m;
/** A header line of a notice OmO wants the parent to answer: its last one, or a task's failure. */
const replyHeader =
  /^\[(?:ALL BACKGROUND TASKS (?:COMPLETE|FINISHED[^\]\n]*)|BACKGROUND TASK (?:ERROR|CANCELLED|INTERRUPTED))\]$/m;
/** OmO's title for a background task's session: `[category] description (@agent subagent)`. */
const taskTitle = /^(.+) \(@[^()\n]+ subagent\)$/;
const taskCategory = /^\[[^\]\n]*\] (.+)$/;
/** The lines naming a task in OmO's notices: `**Description:** d` and `- \`bg_id\`: d [STATUS]`. */
const taskLine = /^(?:\*\*Description:\*\* |- `[^`\n]+`: )(.+)$/;
/** The same lines' task ids: `**ID:** \`bg_id\`` and `- \`bg_id\`: d`. */
const taskIDLine = /^(?:\*\*ID:\*\* |- )`([^`\n]+)`/;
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

/**
 * Whether a notice may concern the background task of a session with this title, running one of
 * these tasks if OmO reported which. OmO names a task in its notices by its id and description,
 * which also titles the task's session. A session of unknown tasks whose title names no
 * description may run any task.
 */
export function concerns(
  notice: string,
  title: string | undefined,
  taskIDs: ReadonlySet<string> | undefined,
): boolean {
  const lines = notice.split("\n");
  if (taskIDs !== undefined)
    return lines.some((line) => taskIDs.has(taskIDLine.exec(line)?.[1] ?? ""));
  const stem = title === undefined ? undefined : taskTitle.exec(title)?.[1];
  if (stem === undefined || nameless.test(stem)) return true;
  const uncategorized = taskCategory.exec(stem)?.[1];
  const descriptions = uncategorized === undefined ? [stem] : [stem, uncategorized];
  return lines.some((line) => {
    const named = taskLine.exec(line)?.[1];
    return (
      named !== undefined &&
      descriptions.some(
        (description) => named === description || named.startsWith(`${description} [`),
      )
    );
  });
}
