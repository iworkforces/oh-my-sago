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

/**
 * Whether a notice may concern the background task whose session has this title. OmO names the
 * task's description in its notices; a session OmO did not title may run any task.
 */
export function concerns(notice: string, title: string | undefined): boolean {
  const stem = title === undefined ? undefined : taskTitle.exec(title)?.[1];
  if (stem === undefined) return true;
  const uncategorized = taskCategory.exec(stem)?.[1];
  const descriptions = uncategorized === undefined ? [stem] : [stem, uncategorized];
  return notice.split("\n").some((line) => {
    const named = taskLine.exec(line)?.[1];
    return (
      named !== undefined &&
      descriptions.some(
        (description) => named === description || named.startsWith(`${description} [`),
      )
    );
  });
}
