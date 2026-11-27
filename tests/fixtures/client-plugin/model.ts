import assert from "node:assert/strict";
import { APICallError } from "@ai-sdk/provider";
import {
  ContentKind,
  MessageRole,
  NativeTool,
  ReasoningEffort,
  TodoStatus,
} from "../../../src/enums.js";
import { aborted, answer, type Script, testModel, variantHeader } from "../scripted-provider.js";

export const clientVariants = [
  ReasoningEffort.Low,
  ReasoningEffort.High,
  ReasoningEffort.ExtraHigh,
] as const;
/** A variant whose own settings an agent's tuning must not replace. */
export const tunedVariant = "tuned";
export const tunedVariantSettings = { textVerbosity: "low", reasoningEffort: "max" } as const;
/** OmO agents with their own model and tuning, each run without a session model. */
export const ClientAgent = { Tuned: "client-tuned", TunedVariant: "client-tuned-variant" } as const;
const tuning = {
  model: "omsago-test/scripted",
  temperature: 0.4,
  top_p: 0.6,
  maxTokens: 10_000_000,
  thinking: { type: "enabled", budgetTokens: 2048 },
  reasoningEffort: "low",
  textVerbosity: "high",
  options: { fixtureAgentOption: true },
};
export const clientAgents = {
  [ClientAgent.Tuned]: tuning,
  [ClientAgent.TunedVariant]: { ...tuning, variant: tunedVariant },
};
/** The file, relative to the location, whose creation ends the `CLIENT_BACKGROUND` shell. */
export const backgroundRelease = "client-background.release";
const review = { content: "review the README", status: TodoStatus.InProgress } as const;
const format = { content: "check the formatter", status: TodoStatus.InProgress } as const;
const formatted = { ...format, status: TodoStatus.Completed } as const;
export const todoStages = {
  firstActive: {
    prompt: "CLIENT_TODO",
    todos: [review, { ...format, status: TodoStatus.Pending }],
  },
  bothActive: { prompt: "CLIENT_TODO_BOTH_ACTIVE", todos: [review, format] },
  secondFinished: { prompt: "CLIENT_TODO_SECOND_DONE", todos: [review, formatted] },
  bothFinished: {
    prompt: "CLIENT_TODO_ALL_DONE",
    todos: [{ ...review, status: TodoStatus.Completed }, formatted],
  },
} as const;

export interface VariantRequest {
  readonly text: string;
  readonly variant: string | undefined;
  readonly reasoningEffort: unknown;
  readonly system: boolean;
}

/** A `CLIENT_OVERRIDE` request: its latest user text and the `override-*` system markers it carried. */
export interface OverrideRequest {
  readonly prompt: string;
  readonly variant: string | undefined;
  readonly systems: readonly string[];
}

export interface Hold {
  /** Settles once the next request whose latest user text has `CLIENT_HOLD` is blocked. */
  readonly entered: Promise<void>;
  /** Lets the blocked request answer; an abort fails it instead. */
  release(): void;
}

export interface ClientModel {
  readonly script: Script;
  /** Settles once the next `CLIENT_CANCEL` request is blocked waiting for its abort signal. */
  blocked(): Promise<void>;
  /** Blocks the next `CLIENT_HOLD` request until released or aborted. */
  hold(): Hold;
  /** The retry delay the fixture's retry hook schedules for a session. */
  retryDelay(sessionID: string): number;
  delayRetries(sessionID: string, delay: number): void;
  /** Makes the session's provider retries wait long enough to stay pending until interrupted. */
  stallRetries(sessionID: string): void;
  readonly variants: readonly VariantRequest[];
  readonly overrides: readonly OverrideRequest[];
}

function toolCall(name: string, input: unknown, id = name): Awaited<ReturnType<Script>> {
  return {
    ...answer(""),
    content: [
      {
        type: ContentKind.ToolCall,
        toolCallId: `client-${id}`,
        toolName: name,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
  };
}

export function clientModel(): ClientModel {
  const waiting: PromiseWithResolvers<void>[] = [];
  const variants: VariantRequest[] = [];
  const overrides: OverrideRequest[] = [];
  const retryDelays = new Map<string, number>();
  let reconnectRetries = 0;
  let pendingHold: { readonly entered: () => void; readonly release: Promise<void> } | undefined;
  let retries = 0;
  let verdicts = 0;
  const script: Script = async (request) => {
    const texts = request.prompt.flatMap((message) =>
      message.role === MessageRole.User
        ? [
            message.content
              .flatMap((part) => (part.type === ContentKind.Text ? [part.text] : []))
              .join("\n"),
          ]
        : [],
    );
    const text = texts.join("\n");
    const latest = texts.at(-1) ?? "";
    if (
      request.prompt.some(
        (message) =>
          message.role === MessageRole.System &&
          message.content.includes("omsago_COMPACTION_CONTEXT"),
      )
    )
      return answer(
        text.includes("CLIENT_COMPACTION_FAILURE")
          ? "invalid summary"
          : "## Objective\n- fixture summary",
      );
    // OpenCode's goal reviewer: one more round, then done.
    if (latest.includes("You are now the reviewer for the session's goal"))
      return answer(
        JSON.stringify(
          verdicts++ === 0
            ? { verdict: "continue", reason: "one reply so far", next_step: "reply again" }
            : { verdict: "done", reason: "the fixture replied twice" },
        ),
      );
    const answered = request.prompt.some((message) => message.role === MessageRole.Tool);
    if (text.includes("CLIENT_VARIANT"))
      variants.push({
        text,
        variant: request.headers?.[variantHeader],
        reasoningEffort: request.providerOptions?.[testModel.providerID]?.["reasoningEffort"],
        system: request.prompt.some(
          (message) =>
            message.role === MessageRole.System && message.content.includes("variant-system"),
        ),
      });
    if (text.includes("CLIENT_OVERRIDE"))
      overrides.push({
        prompt: latest,
        variant: request.headers?.[variantHeader],
        systems: request.prompt.flatMap((message) =>
          message.role === MessageRole.System ? (message.content.match(/override-\w+/g) ?? []) : [],
        ),
      });
    if (latest.includes("CLIENT_HOLD") && pendingHold !== undefined) {
      const hold = pendingHold;
      pendingHold = undefined;
      const signal = request.abortSignal;
      signal?.throwIfAborted();
      const interrupted = aborted(signal);
      hold.entered();
      await Promise.race([hold.release, interrupted]);
    }
    if (latest.includes("CLIENT_FAIL_ONCE")) throw new ScriptFailure(false);
    if (text.includes("CLIENT_STALLED_RETRY")) throw new ScriptFailure(true);
    if (latest.includes("CLIENT_RECONNECT_RETRY") && reconnectRetries++ < 2)
      throw new ScriptFailure(true);
    if (text.includes("CLIENT_RETRY") && retries++ === 0) throw new ScriptFailure(true);
    const [marker] = latest.split(/\s/, 1);
    const todo = Object.values(todoStages).find((stage) => stage.prompt === marker);
    if (
      (todo !== undefined || marker === "CLIENT_TODO_INVALID") &&
      request.prompt.findLast(
        (message) => message.role === MessageRole.User || message.role === MessageRole.Tool,
      )?.role !== MessageRole.Tool
    ) {
      assert.ok(request.tools?.some((tool) => tool.name === NativeTool.TodoWrite) === true);
      return toolCall(
        NativeTool.TodoWrite,
        { todos: todo?.todos ?? [{ content: "invalid", status: "unknown" }] },
        marker,
      );
    }
    if (text.includes("CLIENT_BACKGROUND") && !answered) {
      const shell = request.tools?.find((tool) => tool.name === NativeTool.Shell);
      assert.ok(shell);
      return toolCall(shell.name, {
        command: `until [ -e ${backgroundRelease} ]; do sleep 0.05; done`,
        background: true,
      });
    }
    if (text.includes("CLIENT_FAILURE")) throw new ScriptFailure(false);
    if (text.includes("CLIENT_CANCEL")) {
      const signal = request.abortSignal;
      signal?.throwIfAborted();
      const blocked = aborted(signal);
      for (const waiter of waiting.splice(0)) waiter.resolve();
      await blocked;
    }
    if (text.includes("CLIENT_READ")) {
      assert.equal(request.maxOutputTokens, 99);
      assert.equal(request.temperature, 0.25);
      assert.ok(text.includes("chat hook") && text.includes("messages hook"));
      assert.ok(
        request.prompt.some(
          (message) =>
            message.role === MessageRole.System &&
            message.content.includes("fixture-system") &&
            message.content.includes("system hook"),
        ),
      );
      if (!answered) {
        const read = request.tools?.find((tool) => tool.name === NativeTool.Read);
        assert.ok(read);
        return toolCall(read.name, { path: "client.txt" });
      }
    }
    return answer("client boundary reply");
  };
  return {
    script,
    blocked() {
      const waiter = Promise.withResolvers<void>();
      waiting.push(waiter);
      return waiter.promise;
    },
    hold() {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      pendingHold = { entered: entered.resolve, release: release.promise };
      return { entered: entered.promise, release: release.resolve };
    },
    retryDelay: (sessionID) => retryDelays.get(sessionID) ?? 10,
    delayRetries(sessionID, delay) {
      retryDelays.set(sessionID, delay);
    },
    stallRetries(sessionID) {
      retryDelays.set(sessionID, 600_000);
    },
    variants,
    overrides,
  };
}

class ScriptFailure extends APICallError {
  constructor(retryable: boolean) {
    super({
      message: retryable ? "scripted capacity failure" : "scripted model failure",
      url: "https://omsago-test.invalid/model",
      requestBodyValues: {},
      statusCode: retryable ? 503 : 400,
      isRetryable: retryable,
    });
  }
}
