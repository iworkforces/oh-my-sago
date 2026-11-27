export type ExpandedCommand = {
  readonly text: string;
  readonly argumentSpan:
    | {
        readonly start: number;
        readonly end: number;
        readonly offset: number;
      }
    | undefined;
};

/** Text-only expansion follows the native OpenCode 2.4.2 config command evaluator. */
export function expandCommand(template: string, input: string): ExpandedCommand {
  const args = (input.match(/\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+/gi) ?? []).map((arg) =>
    arg.replace(/^["']|["']$/g, ""),
  );
  let last = 0;
  for (const match of template.matchAll(/\$[1-9]\d*/g))
    last = Math.max(last, Number(match[0].slice(1)));

  const argumentOffsets: number[] = [];
  let delta = 0;
  const replaced = template.replace(
    /\$(?:ARGUMENTS|([1-9]\d*))/g,
    (match, index: string | undefined, offset: number) => {
      const position = Number(index);
      const replacement =
        index === undefined
          ? input
          : position === last
            ? args.slice(position - 1).join(" ")
            : (args[position - 1] ?? "");
      if (index === undefined) argumentOffsets.push(offset + delta);
      delta += replacement.length - match.length;
      return replacement;
    },
  );
  const append = last === 0 && argumentOffsets.length === 0 && input.trim() !== "";
  const expanded = append ? `${replaced}\n\n${input}` : replaced;
  if (append) argumentOffsets.push(replaced.length + 2);

  const text = expanded.trim();
  const [argumentsAt] = argumentOffsets;
  if (argumentsAt === undefined || argumentOffsets.length !== 1)
    return { text, argumentSpan: undefined };

  // Intersect the raw insertion with the native trim window, in input coordinates.
  const trimStart = expanded.length - expanded.trimStart().length;
  const start = Math.max(0, trimStart - argumentsAt);
  const end = Math.min(input.length, trimStart + text.length - argumentsAt);
  const argumentSpan = start < end ? { start, end, offset: argumentsAt - trimStart } : undefined;
  return { text, argumentSpan };
}
