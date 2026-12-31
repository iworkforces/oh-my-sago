import type { SessionContext } from "@opencode/plugin/promise/session";
import type { z } from "zod";
import { ignoredMetadata } from "../drift.js";
import { type NativePermission, nativeAction } from "../domains/permissions.js";
import { legacyName } from "../domains/value.js";
import { ContentKind, DefaultModelVariant, MessageRole, RecordType } from "../enums.js";
import type { RequestHistory, RequestInput, ResolvedSwitch } from "../session/model.js";
import { type permission, promptBody } from "./requests.js";

export const clientMetadata = "omsago.client";

export const promptOverrides: z.ZodObject<
  Pick<
    (typeof promptBody)["shape"],
    | "system"
    | "tools"
    | "variant"
    | "temperature"
    | "topP"
    | "topK"
    | "maxOutputTokens"
    | "options"
    | "params"
  >
> = promptBody
  .pick({
    system: true,
    tools: true,
    variant: true,
    temperature: true,
    topP: true,
    topK: true,
    maxOutputTokens: true,
    options: true,
    params: true,
  })
  .strip();
export type PromptOverrides = z.infer<typeof promptOverrides>;

export function permissionRules(rules: readonly z.infer<typeof permission>[]): NativePermission[] {
  return rules.map((rule) => ({
    action: nativeAction(rule.permission),
    resource: rule.pattern,
    effect: rule.action,
  }));
}

/** A user record's stored overrides; a value they don't parse from reads as none. */
export function storedOverrides(
  sessionID: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
): PromptOverrides | undefined {
  const stored = metadata?.[clientMetadata];
  if (stored === undefined) return undefined;
  const parsed = promptOverrides.safeParse(stored);
  if (parsed.success) return parsed.data;
  ignoredMetadata(sessionID, clientMetadata);
  return undefined;
}

/** What one primary request read as its model was resolved. */
export type Turn = {
  /** The latest user record's prompt overrides; `undefined` when it had none. */
  readonly overrides: PromptOverrides | undefined;
  readonly message: RequestHistory["message"];
};

type SessionModel = NonNullable<ResolvedSwitch["model"]>;

type Admission = { readonly id: string; readonly at: number };

export interface HandedAdmission extends Admission {
  readonly sessionID: string;
  readonly notice: string;
}

/**
 * Hands each primary request the prompt overrides stored on the latest user record that existed
 * when its model was resolved. `experimental.model.resolve` records them and the same request's
 * `context` hook takes them, so no turn outlives the request that read it. Parent session hooks
 * apply them after their own legacy transformations. That hook hands the request's legacy input on
 * to its `model.request` the same way. Also keeps the prompt each of OmO's notices to a session
 * came in, which OmO may send again, for `noticeMs`, and the model OmO last named for a session
 * without a variant.
 */
export class ClientSessionState {
  readonly #resolved = new Map<string, Turn>();
  readonly #inputs = new Map<string, RequestInput>();
  readonly #notices = new Map<string, Map<string, Admission>>();
  readonly #named = new Map<string, SessionModel>();
  readonly #noticeMs: number;

  /**
   * OmO sends a notice again within minutes at most: it defers waking a busy parent for up to a
   * minute, and dispatches a wake once more when no answer follows.
   */
  constructor(noticeMs: number = 10 * 60_000) {
    this.#noticeMs = noticeMs;
  }

  delete(sessionID: string): void {
    this.#resolved.delete(sessionID);
    this.#inputs.delete(sessionID);
    this.#notices.delete(sessionID);
    this.#named.delete(sessionID);
  }

  /**
   * Forgets every session, for a closed bridge. A stopped one still routes prompts, whose notices
   * this keeps until the bridge closes.
   */
  clear(): void {
    this.#resolved.clear();
    this.#inputs.clear();
    this.#notices.clear();
    this.#named.clear();
  }

  /** Records a model OmO named without a variant, with the variant the session has on it. */
  named(sessionID: string, model: SessionModel): void {
    this.#named.set(sessionID, model);
  }

  /** Whether `model`, the session's own, is still the one `named` recorded, at that variant. */
  leftVariant(sessionID: string, model: SessionModel): boolean {
    const named = this.#named.get(sessionID);
    return (
      named?.providerID === model.providerID &&
      named.id === model.id &&
      // OpenCode reports a model that was selected without a variant as on its default one.
      (named.variant ?? DefaultModelVariant) === (model.variant ?? DefaultModelVariant)
    );
  }

  handOff(): HandedAdmission[] {
    const at = Date.now();
    return Array.from(this.#notices).flatMap(([sessionID, admissions]) =>
      Array.from(admissions).flatMap(([notice, admission]) =>
        at - admission.at < this.#noticeMs ? [{ ...admission, sessionID, notice }] : [],
      ),
    );
  }

  /** Preserve the original timestamp, so a reload never starts a new deduplication window. */
  restore(handed: readonly HandedAdmission[], kept: ReadonlySet<string>): void {
    const now = Date.now();
    for (const { id, at, sessionID, notice } of handed) {
      if (!kept.has(sessionID) || now - at >= this.#noticeMs) continue;
      const admissions = this.#notices.get(sessionID) ?? new Map<string, Admission>();
      const existing = admissions.get(notice);
      if (existing !== undefined && now - existing.at < this.#noticeMs) continue;
      admissions.set(notice, { id, at });
      this.#notices.set(sessionID, admissions);
    }
  }

  /** Records the id of the prompt that brought these notices to the session, forgetting old ones. */
  noticed(sessionID: string, notices: readonly string[], id: string): void {
    const at = Date.now();
    for (const [session, admitted] of this.#notices) {
      for (const [notice, earlier] of admitted)
        if (at - earlier.at >= this.#noticeMs) admitted.delete(notice);
      if (admitted.size === 0) this.#notices.delete(session);
    }
    const admitted = this.#notices.get(sessionID) ?? new Map<string, Admission>();
    for (const notice of notices) admitted.set(notice, { id, at });
    this.#notices.set(sessionID, admitted);
  }

  /** The id of the prompt that brought this notice to the session within `noticeMs`, if any. */
  noticeID(
    sessionID: string,
    notice: string,
    pending: readonly HandedAdmission[] = [],
  ): string | undefined {
    const now = Date.now();
    const admitted = this.#notices.get(sessionID)?.get(notice);
    if (admitted !== undefined && now - admitted.at < this.#noticeMs) return admitted.id;
    return pending.find(
      (entry) =>
        entry.sessionID === sessionID && entry.notice === notice && now - entry.at < this.#noticeMs,
    )?.id;
  }

  /** Reads the latest user record for a primary request and keeps its turn for `take`. */
  async variant(
    sessionID: string,
    read: () => Promise<RequestHistory>,
  ): Promise<string | undefined> {
    // A request whose resolution fails must not leave an earlier request's turn or input behind.
    this.#resolved.delete(sessionID);
    this.#inputs.delete(sessionID);
    const { records, message } = await read();
    const userIndex = records.findLastIndex((record) => record.type === RecordType.User);
    const turn = { overrides: storedOverrides(sessionID, records[userIndex]?.metadata), message };
    this.#resolved.set(sessionID, turn);
    // A later native model switch wins over the prompt's variant, not its other overrides.
    const switchIndex = records.findLastIndex((record) => record.type === RecordType.ModelSwitched);
    return switchIndex > userIndex ? undefined : turn.overrides?.variant;
  }

  /** Removes and returns the turn the session's latest primary resolution recorded. */
  take(sessionID: string): Turn | undefined {
    const turn = this.#resolved.get(sessionID);
    this.#resolved.delete(sessionID);
    return turn;
  }

  /** Keeps the legacy input of the session's current primary request for `takeInput`. */
  keepInput(sessionID: string, input: RequestInput): void {
    this.#inputs.set(sessionID, input);
  }

  /** Removes and returns that input; a request the host sends again finds none. */
  takeInput(sessionID: string): RequestInput | undefined {
    const input = this.#inputs.get(sessionID);
    this.#inputs.delete(sessionID);
    return input;
  }

  /**
   * Applies `turn`, or without one the overrides on the request's latest user message, as for
   * compaction and generate requests, which resolve no turn of their own.
   */
  apply(event: SessionContext, turn: Turn | undefined): void {
    const overrides =
      turn === undefined
        ? storedOverrides(
            event.sessionID,
            event.messages.findLast((message) => message.role === MessageRole.User)?.metadata,
          )
        : turn.overrides;
    if (overrides === undefined) return;
    if (overrides.system !== undefined)
      event.system.push({ type: ContentKind.Text, text: overrides.system });
    const {
      system: _system,
      variant: _variant,
      tools,
      options,
      params,
      maxOutputTokens,
      ...generation
    } = overrides;
    Object.assign(event.options, options, params, generation);
    if (maxOutputTokens !== undefined) event.options.maxTokens = maxOutputTokens;
    for (const name of Object.keys(event.tools)) {
      if (tools?.[legacyName(name)] === false || tools?.[name] === false) delete event.tools[name];
    }
  }
}
