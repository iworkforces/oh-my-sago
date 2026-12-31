import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { raceAbort } from "../../src/client/signal.js";
import { OmoAgentName, ReasoningEffort, RecordType, SessionOutcome } from "../../src/enums.js";
import { cliHost } from "./cli-host.js";
import type { FallbackReceipt } from "./omsago-receipts.js";

const directory = z.string().min(1).parse(process.argv[2]);
const providerID = "relay";
/** The agent's own model, then its fallback models in the order OmO tries them. */
const chain = ["relay-main", "relay-first", "relay-second", "relay-third"] as const;
const [main, first, second, third] = chain;
const agent = "Fallback Sisyphus";

const event = (type: string, data: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const stream = (...events: string[]) =>
  new Response(events.join(""), { headers: { "content-type": "text/event-stream" } });
const refuse = (status: number, message: string) =>
  Response.json({ type: "error", error: { type: "api_error", message } }, { status });
const lost = "The relay lost its upstream";
const failed = () => refuse(500, lost);

interface Case {
  readonly prompt: string;
  /** The model the session is created with; without one it runs its agent's. */
  readonly model?: string;
  readonly variant?: string;
  readonly fails: readonly string[];
  readonly answers: string;
  /** What a failing model answers, given the event that opens a stream. */
  readonly failure: (start: string) => Response;
}
/** What the models of a session do, told apart by its prompt. */
const cases = {
  // The connection answers 200 and then breaks off, as a proxy reports an upstream it lost.
  stream: {
    prompt: "FALLBACK_STREAM",
    model: main,
    variant: ReasoningEffort.Low,
    fails: [main],
    answers: first,
    failure: (start) =>
      stream(start, event("error", { error: { type: "api_error", message: lost } })),
  },
  // OmO takes this one from the failed message's update alone.
  quota: {
    prompt: "FALLBACK_QUOTA",
    model: main,
    fails: [main],
    answers: first,
    failure: () => refuse(402, "This organization reached its hard billing limit"),
  },
  // The user picked a model of the chain, which OmO must neither run again nor go back behind.
  picked: {
    prompt: "FALLBACK_PICKED",
    model: first,
    fails: [first],
    answers: second,
    failure: failed,
  },
  chain: {
    prompt: "FALLBACK_CHAIN",
    model: main,
    fails: chain.slice(0, -1),
    answers: third,
    failure: failed,
  },
  // OmO's think mode sets an effort for this prompt when it sees none.
  effort: {
    prompt: "Think about this: FALLBACK_EFFORT",
    model: main,
    variant: ReasoningEffort.Low,
    fails: chain.slice(0, -1),
    answers: third,
    failure: failed,
  },
  unset: {
    prompt: "FALLBACK_UNSET",
    fails: [main, first],
    answers: second,
    failure: failed,
  },
  // The next prompt of the session `stream` left on the first fallback model, which now fails too.
  later: {
    prompt: "FALLBACK_LATER",
    fails: [main, first],
    answers: second,
    failure: failed,
  },
} as const satisfies Record<string, Case>;
type CaseName = keyof typeof cases;
interface Asked {
  readonly model: string;
  readonly effort: string;
}
const start = (run: Case): Case & { asked: Asked[]; answered: PromiseWithResolvers<void> } => ({
  ...run,
  asked: [],
  answered: Promise.withResolvers<void>(),
});
const runs = {
  stream: start(cases.stream),
  quota: start(cases.quota),
  picked: start(cases.picked),
  chain: start(cases.chain),
  effort: start(cases.effort),
  unset: start(cases.unset),
  later: start(cases.later),
} satisfies Record<CaseName, unknown>;
const requested = z.object({
  model: z.string(),
  thinking: z.json().optional(),
  output_config: z.json().optional(),
});

/** A server that speaks Anthropic's Messages API, as the user's own proxy does. */
using relay = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const text = await request.text();
    const { model, thinking, output_config } = requested.parse(JSON.parse(text));
    // A request holds the whole session, so the last of its prompts names the turn.
    const run = Object.values(runs).findLast(({ prompt }) => text.includes(prompt));
    run?.asked.push({ model, effort: JSON.stringify({ thinking, output_config }) });
    const opening = event("message_start", {
      message: {
        id: "msg_relay",
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    if (run?.fails.includes(model) === true) return run.failure(opening);
    if (model === run?.answers) run.answered.resolve();
    return stream(
      opening,
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: model } }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      }),
      event("message_stop", {}),
    );
  },
});

await mkdir(join(directory, ".omo"));
await Bun.write(
  join(directory, ".omo", "omo.json"),
  JSON.stringify({
    "[opencode]": {
      telemetry: false,
      runtime_fallback: true,
      disabled_mcps: ["websearch", "context7", "grep_app"],
      disabled_skills: ["security-research", "security-review"],
      agents: {
        [OmoAgentName.Sisyphus]: {
          displayName: agent,
          model: `${providerID}/${main}`,
          fallback_models: chain.slice(1).map((id) => `${providerID}/${id}`),
        },
      },
    },
  }),
);
await using host = await cliHost(
  directory,
  ["./fallback-plugin/", "./omsago-plugin/"].map((path) =>
    fileURLToPath(new URL(path, import.meta.url)),
  ),
  {
    provider: {
      [providerID]: {
        npm: "@ai-sdk/anthropic",
        name: providerID,
        options: { apiKey: "fixture", baseURL: new URL("/v1", relay.url).href },
        models: Object.fromEntries(
          chain.map((id) => [id, { reasoning: true, limit: { context: 200_000, output: 32_000 } }]),
        ),
      },
    },
  },
  { notices: "omsago-fallback" },
);
const opencode = OpenCode.make({ baseUrl: host.url, fetch: host.locationFetch });

/** The models a prompt ran on until one answered, the efforts they were asked for and the outcome. */
async function turns(name: CaseName, earlier?: string) {
  const { prompt, model, variant, asked, answered } = runs[name];
  const sessionID =
    earlier ??
    (
      await opencode.session.create({
        location: { directory },
        agent,
        title: name,
        ...(model === undefined
          ? {}
          : { model: { providerID, id: model, ...(variant === undefined ? {} : { variant }) } }),
      })
    ).id;
  await opencode.session.prompt({ sessionID, text: prompt });
  const signal = AbortSignal.timeout(20_000);
  const reached = await raceAbort(signal, answered.promise).then(
    () => true,
    (error: unknown) => {
      if (!signal.aborted) throw error;
      return false;
    },
  );
  if (reached) await opencode.experimental.session.wait({ sessionID }, { signal });
  const records = await opencode.session.context({ sessionID });
  return {
    sessionID,
    ran: {
      models: asked.map((request) => request.model),
      outcome: records.findLast((record) => record.type === RecordType.Idle)?.outcome,
    },
    efforts: [...new Set(asked.map(({ effort }) => effort))],
  };
}

const [[streamed, later], billed, picked, chained, kept, unset] = await Promise.all([
  turns("stream").then(async (run) => [run, await turns("later", run.sessionID)] as const),
  turns("quota"),
  turns("picked"),
  turns("chain"),
  turns("effort"),
  turns("unset"),
]);
const outcome = SessionOutcome.Succeeded;
assert.deepEqual(
  {
    streamed: streamed.ran,
    billed: billed.ran,
    picked: picked.ran,
    chained: chained.ran,
    kept: kept.ran,
    unset: unset.ran,
    later: later.ran,
  },
  {
    streamed: { models: [main, first], outcome },
    billed: { models: [main, first], outcome },
    picked: { models: [first, second], outcome },
    // Each model once: OmO keeps its place in the chain from one failure to the next.
    chained: { models: chain, outcome },
    kept: { models: chain, outcome },
    unset: { models: [main, first, second], outcome },
    // On from the model that failed, not over it again.
    later: { models: [first, second], outcome },
  },
);
assert.equal(kept.efforts.length, 1, `a model got another effort: ${kept.efforts.join(", ")}`);
assert.deepEqual([streamed.efforts, later.efforts], [kept.efforts, kept.efforts]);
assert.notDeepEqual(kept.efforts, chained.efforts, "the session's effort never reached a model");
console.log(
  JSON.stringify({
    brokenStream: "passed",
    hardLimit: "passed",
    pickedModel: "passed",
    wholeChain: "passed",
    keptEffort: "passed",
    unsetModel: "passed",
    laterFailure: "passed",
  } satisfies FallbackReceipt),
);
