import type {
  AppAgentsData,
  ConfigGetData,
  ProjectCurrentData,
  ProviderListData,
  SessionListData,
  SessionMessagesData,
  TuiShowToastData,
} from "@opencode-ai/sdk";
import type {
  AppSkillsData,
  SessionMessagesData as CursorSessionMessagesData,
} from "@opencode-ai/sdk/v2";
import type { RequestOptions } from "@opencode-ai/sdk/v2/gen/client";

export const LegacyMethod: {
  readonly Get: "GET";
  readonly Post: "POST";
  readonly Patch: "PATCH";
  readonly Delete: "DELETE";
} = {
  Get: "GET",
  Post: "POST",
  Patch: "PATCH",
  Delete: "DELETE",
} as const satisfies Record<string, NonNullable<RequestOptions["method"]>>;

type SessionSegment = SessionListData["url"] extends `/${infer Segment}` ? Segment : never;
export const legacySessionSegment: SessionSegment = "session";

export const LegacyPath: {
  readonly Agent: AppAgentsData["url"];
  readonly Config: ConfigGetData["url"];
  readonly CurrentProject: ProjectCurrentData["url"];
  readonly Provider: ProviderListData["url"];
  readonly ShowToast: TuiShowToastData["url"];
  readonly Skill: AppSkillsData["url"];
} = {
  Agent: "/agent",
  Config: "/config",
  CurrentProject: "/project/current",
  Provider: "/provider",
  ShowToast: "/tui/show-toast",
  Skill: "/skill",
};

// OmO sends v2's cursor key to the v1 message route, though the v1 SDK omits it.
type MessageQuery = NonNullable<SessionMessagesData["query"]> &
  Pick<NonNullable<CursorSessionMessagesData["query"]>, "before">;

export const LegacyQuery: {
  readonly Directory: "directory";
  readonly Limit: "limit";
  readonly Before: "before";
} = {
  Directory: "directory" satisfies keyof NonNullable<SessionListData["query"]>,
  Limit: "limit" satisfies keyof MessageQuery,
  Before: "before" satisfies keyof MessageQuery,
};

export const legacyNextCursorHeader = "x-next-cursor";
