import type { SessionContext } from "@opencode/plugin/promise/session";
import type { Model } from "@opencode-ai/sdk";

// OmO sets an agent's options for the model it configures, and then a category, a fallback or the
// user runs that agent on another maker's. OpenCode v1's provider packages left out what their API
// refuses. OpenCode 2 sends every option it is given, and one refused option fails the request.

/** APIs that refuse an option they have no parameter for, by the host's packages that speak them. */
const apis = [
  {
    packages: [
      "openai",
      "openai/responses",
      "openai/chat",
      "azure/responses",
      "azure/chat",
      // GitHub Copilot.
      "openai-compatible-responses",
    ],
    unknown: ["thinking"],
  },
  { packages: ["anthropic", "anthropic-compatible"], unknown: ["textVerbosity"] },
  {
    packages: ["google", "google-vertex/gemini"],
    unknown: ["thinking", "textVerbosity"],
  },
];

/** Takes the options that the API of its model refuses out of a request. */
export function dropRefusedOptions(
  request: Pick<SessionContext, "options">,
  { npm }: Model["api"],
): void {
  const api = apis.find(({ packages }) =>
    packages.some((name) => npm === `@opencode/ai/providers/${name}`),
  );
  const refused = new Set(api?.unknown);
  request.options = Object.fromEntries(
    Object.entries(request.options).filter(([key]) => !refused.has(key)),
  );
}
