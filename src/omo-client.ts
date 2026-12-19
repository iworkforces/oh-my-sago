import type { OpencodeClient } from "@opencode-ai/sdk";

/**
 * The client OmO is handed. The legacy SDK resolves a refused prompt with an error response, which
 * OmO's idle dispatcher takes for sent, so a continuation for an unknown model reads as dispatched
 * while OpenCode ran no turn. Here `prompt` and `promptAsync` reject instead, with the SDK's own
 * error: the refusal's message, and its status and body as `cause`. An admission and a completed
 * reply resolve as before, and every other call, like the ordinary client, still resolves with the
 * response envelope.
 */
export function omoClient<Client extends Pick<OpencodeClient, "session">>(client: Client): Client {
  const session = new Proxy(client.session, {
    get(target, key): unknown {
      if (key === "prompt")
        return (options: Parameters<typeof target.prompt>[0]) =>
          target.prompt({ ...options, throwOnError: true });
      if (key === "promptAsync")
        return (options: Parameters<typeof target.promptAsync>[0]) =>
          target.promptAsync({ ...options, throwOnError: true });
      return Reflect.get(target, key);
    },
  });
  return new Proxy(client, {
    get: (target, key): unknown => (key === "session" ? session : Reflect.get(target, key)),
  });
}
