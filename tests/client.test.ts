import { expect, test } from "bun:test";
import { runScenario } from "./fixtures/run-scenario.js";

const scripted = { providerID: "omsago-test", modelID: "scripted" };
/** What an OmO agent's own tuning gives its requests, under the scripted model's output limit. */
const agentRequest = {
  temperature: 0.4,
  topP: 0.6,
  maxOutputTokens: 32_000,
  options: {
    fixtureAgentOption: true,
    reasoningEffort: "low",
    textVerbosity: "high",
    thinking: { type: "enabled", budgetTokens: 2048 },
  },
};
const tunedTurn = (
  agent: string,
  variant: string | undefined,
  params: Readonly<Record<string, unknown>>,
) => [
  { hook: "chat.message", agent, model: scripted, ...(variant === undefined ? {} : { variant }) },
  { hook: "chat.params", agent, model: scripted, ...params },
];

test("the legacy client preserves discovery envelopes, session lifecycle, pagination, cancellation and event recovery", async () => {
  const result = await runScenario("./client-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    discovery: "passed",
    sessions: "passed",
    sessionPermissions: "passed",
    notFound: "passed",
    pagination: "passed",
    cursorCycle: "passed",
    invalidReleaseDate: "passed",
    selectiveHistory: "passed",
    turns: "passed",
    errors: "passed",
    cancellation: "passed",
    promptAbort: "passed",
    events: "passed",
    compaction: "passed",
    compactionCorrelation: "passed",
    compactionEvents: "passed",
    backgroundWait: "passed",
    idleHold: "passed",
    idleHoldContinue: "passed",
    idleHoldExpiry: "passed",
    idleHoldGoal: "passed",
    idleHoldUnmanaged: "passed",
    idleHoldYoung: "passed",
    idleHoldGoalless: "passed",
    parentNotice: "passed",
    repeatedNotice: "passed",
    noticeWake: "passed",
    siblingNotice: "passed",
    taskNotice: "passed",
    noticeMemory: "passed",
    noticeWait: "passed",
    noticePace: "passed",
    queuedTask: "passed",
    retiredLink: "passed",
    reloadedChild: "passed",
    reloadedWait: "passed",
    lapsedWait: "passed",
    reloadedNotice: "passed",
    agentResult: "passed",
    agentHandOff: "passed",
    retryNotice: "passed",
    contractDrift: "passed",
    poisonedHistory: "passed",
    toasts: "passed",
    toastSessions: "passed",
    retainedNotices: "passed",
    noticeKinds: "passed",
    noticeWithdrawal: "passed",
    compatibilityStatus: "passed",
    retry: "passed",
    variants: "passed",
    queuedOverrides: "passed",
    overridesAfterFailure: "passed",
    storedOverrides: "passed",
    rejectedSwitch: "passed",
    startup: "passed",
    recovery: "passed",
    coalescing: "passed",
    stalledHandler: "passed",
    stalledSeed: "passed",
    stoppedDelivery: "passed",
    closedTransport: "passed",
    rejectedHalt: "passed",
    olderHandOff: "passed",
    unreadableHandOff: "passed",
    successor: "passed",
    deletedByEvent: "passed",
    deletedByRoute: "passed",
    retryAfterStop: "passed",
    locationScope: "passed",
    retryRecovery: "passed",
    subagents: "passed",
    systemMetadata: "passed",
    agentTuning: {
      agent: {
        hooks: tunedTurn("client-tuned", undefined, agentRequest),
        provider: [agentRequest],
      },
      // The variant's own settings keep their values over the agent's.
      variant: {
        hooks: tunedTurn("client-tuned-variant", "tuned", {
          ...agentRequest,
          options: { fixtureAgentOption: true, thinking: agentRequest.options.thinking },
        }),
        provider: [
          {
            ...agentRequest,
            variant: "tuned",
            options: { ...agentRequest.options, reasoningEffort: "max", textVerbosity: "low" },
          },
        ],
      },
      override: {
        hooks: tunedTurn("client-tuned", undefined, {
          ...agentRequest,
          temperature: 0.45,
          options: { ...agentRequest.options, reasoningEffort: "high", textVerbosity: "medium" },
        }),
        provider: [
          {
            ...agentRequest,
            temperature: 0.45,
            options: { ...agentRequest.options, reasoningEffort: "high", textVerbosity: "medium" },
          },
        ],
      },
      // OmO's fallback retry switches the session model and names its effort at the top level.
      fallback: {
        sessionModel: { providerID: "omsago-test", id: "scripted", variant: "default" },
        hooks: tunedTurn("client-tuned", "high", {
          ...agentRequest,
          options: { ...agentRequest.options, reasoningEffort: "xhigh" },
        }),
        provider: [
          {
            ...agentRequest,
            variant: "high",
            options: { ...agentRequest.options, reasoningEffort: "xhigh" },
          },
        ],
      },
      defaultAgent: [{ hook: "chat.message", agent: "build", model: scripted }],
      listed: {
        temperature: 0.4,
        topP: 0.6,
        options: { ...agentRequest.options, maxTokens: 10_000_000 },
      },
    },
  });
}, 90_000);

test("native todowrite lists reach the legacy todo API and survive compaction and restart", async () => {
  const result = await runScenario("./client-todo-scenario.ts");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    todos: "passed",
    todoFailure: "passed",
    restart: "passed",
  });
}, 90_000);
