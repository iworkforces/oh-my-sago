import { driftedContract } from "../drift.js";
import { hideMarkers } from "../session/markers.js";
import { reminderBlock } from "../session/messages.js";

/** A header line of OmO's background task notice, such as `[BACKGROUND TASK RESULT READY]`. */
const noticeHeader = /^\[(?:ALL )?BACKGROUND TASKS? [^\]\n]+\]$/m;
const noticeHeaders = new RegExp(noticeHeader.source, "gm");
/** The headers OmO 5.1.84 gives its notices, each a whole line. */
const knownHeader =
  /^\[(?:BACKGROUND TASK (?:RESULT READY|COMPLETED|ERROR|CANCELLED|INTERRUPTED|RETRYING|RETRY SESSION READY)|ALL BACKGROUND TASKS (?:COMPLETE|FINISHED - \d+ FAILED))\]$/;
/** The header line of OmO's last notice to a parent, sent once none of its tasks still runs. */
const lastNoticeHeader = /^\[ALL BACKGROUND TASKS (?:COMPLETE|FINISHED[^\]\n]*)\]$/m;
/** A header line of a notice OmO wants the parent to answer: its last one, or a task's failure. */
const replyHeader =
  /^\[(?:ALL BACKGROUND TASKS (?:COMPLETE|FINISHED[^\]\n]*)|BACKGROUND TASK (?:ERROR|CANCELLED|INTERRUPTED))\]$/m;
/** The header line of OmO's notices that it runs a task again, in a new session. */
const rerunHeader = /^\[BACKGROUND TASK RETRY(?:ING| SESSION READY)\]$/m;
/** The header of OmO's notice that it requeued a task, whose description it follows with a source. */
const retryingHeader = /^\[BACKGROUND TASK RETRYING\]$/m;
/** What that notice adds after the description: ` via <source>`, such as ` via session.error`. */
const retrySource = /^ via [a-z][\w.:-]*$/;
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
/** What OmO's `background_cancel` returns for the one task it cancelled. */
const cancelledTask = /^(?:Pending task|Task) cancelled successfully\n\nTask ID: (\S+)\n/;
/** What it returns for all of a session's tasks, a table of the tasks it cancelled. */
const cancelledSummary = /^Cancelled \d+ background task\(s\):\n/;
const cancelledRow = /^\| `([^`\n]+)` \|/gm;

/** The background task headers in a text that OmO's notices are not known to use. */
export function unknownNoticeHeaders(text: string): string[] {
  return (text.match(noticeHeaders) ?? []).filter((header) => !knownHeader.test(header));
}

/**
 * Whether a text holds one of OmO's notices, by any background task header. A header this build
 * does not know still counts, and is reported once as drift.
 */
export function isNotice(text: string): boolean {
  if (!noticeHeader.test(text)) return false;
  const [header] = unknownNoticeHeaders(text);
  if (header !== undefined) driftedContract("background task notice header", { header });
  return true;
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
  /** Whether the notice says OmO requeued the task, naming it with the source of the failure. */
  readonly retrying: boolean;
}

/** The tasks OmO's notices name, each one `<system-reminder>` block. */
function noticeTasks(text: string): NoticeTask[] {
  return (text.match(reminderBlock) ?? [text]).flatMap((block) => {
    const listed = [...block.matchAll(listedTask)].map(([, id, named]) => ({
      id,
      named,
      retrying: false,
    }));
    const id = noticeTaskID.exec(block)?.[1];
    const named = noticeTaskDescription.exec(block)?.[1];
    return id === undefined && named === undefined
      ? listed
      : [...listed, { id, named, retrying: retryingHeader.test(block) }];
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

/** The tasks a `background_cancel` call cancelled, which OmO does without a notice. */
export function cancelledTasks(output: string): string[] {
  const task = cancelledTask.exec(output)?.[1];
  if (task !== undefined) return [task];
  return cancelledSummary.test(output)
    ? [...output.matchAll(cancelledRow)].flatMap(([, id]) => (id === undefined ? [] : [id]))
    : [];
}

/** A task's prompt as OmO sends it to the task's session, without OmO's markers or trailing space. */
export function taskPrompt(text: string): string {
  return hideMarkers(text).text.trimEnd();
}

/**
 * Whether a session's first prompt starts the task OmO launched with this prompt, both as
 * `taskPrompt` gives them. OmO may add to the task's prompt after a line break, as it does for a
 * planning agent, or for a retry of a task the model continued, keeping any space the prompt ended
 * with before that break.
 */
export function startsTask(first: string, prompt: string): boolean {
  return (
    first === prompt || (first.startsWith(prompt) && /^[^\S\n]*\n/.test(first.slice(prompt.length)))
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
 * which also titles the task's session, and adds the failure's source to the description when it
 * requeues the task. A session of unknown tasks goes by its description, or with any notice if its
 * title names none, but never with the tasks OmO reported others run.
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
    ({ named, retrying }) =>
      named !== undefined &&
      descriptions.some(
        (description) =>
          named === description ||
          named.startsWith(`${description} [`) ||
          (retrying &&
            named.startsWith(description) &&
            retrySource.test(named.slice(description.length))),
      ),
  );
}
