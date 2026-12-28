import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runOmo } from "./omo-location.js";

// What the installed OmO, as omsago loads it, tells the user about skill folders and the model about
// the result of a tool call.
const config = process.env["XDG_CONFIG_HOME"];
assert.ok(config !== undefined);
const result = "The log says: invalid json";

await runOmo(async ({ open, toasts, home }) => {
  const skillErrors = (): string[] =>
    toasts.flatMap(({ title, message }) => (title === "Skill load error" ? [message] : []));
  // This home has none of the folders where OmO looks for a user's skills.
  const { after } = await open("without");
  const absent = skillErrors();
  // Here two of them are there and hold no skills: one leads nowhere, the other is a file.
  const unreadable = [join(config, "opencode", "skills"), join(home, ".agents", "skills")] as const;
  await Promise.all(unreadable.map((path) => mkdir(join(path, ".."), { recursive: true })));
  await symlink(join(home, "nowhere"), unreadable[0]);
  await writeFile(unreadable[1], "");
  await open("with");
  const later = skillErrors().slice(absent.length);
  return {
    absent,
    unreadable: unreadable.map((path) => later.some((message) => message.includes(path))),
    others: later.filter((message) => !unreadable.some((path) => message.includes(path))),
    result,
    execute: await after("execute", result),
    edit: await after("edit", result),
  };
});
