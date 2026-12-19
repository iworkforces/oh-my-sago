import assert from "node:assert/strict";
import { OpenCode } from "@opencode/client";
import { z } from "zod";
import { OmoAgentName, ToastVariant } from "../../src/enums.js";
import { type CompatibilityInspection, noHooksNotice, toastRpc } from "../../src/toast.js";
import type { CliHost, CliLocation } from "./cli-host.js";

const agentList = z.object({ data: z.array(z.object({ id: z.string() })) });
const hookSetDrift = "contract\nhook set";
export const own = "omsago-legacy-own";
// The host defines `explore` itself, so only the other names show that OmO's agents are present.
const omoAgents = Object.values(OmoAgentName).filter((name) => name !== OmoAgentName.Explore);

type Startup = Pick<CompatibilityInspection, "phase" | "unrouted" | "notices"> & {
  readonly agents: readonly string[];
};

export async function startupOf(host: CliHost, location: CliLocation): Promise<Startup> {
  const rpc = OpenCode.make({ baseUrl: host.url, fetch: location.locationFetch }).rpc(toastRpc);
  const signal = () => ({ signal: AbortSignal.timeout(10_000) });
  return {
    phase: (await rpc.inspect({}, signal())).phase,
    unrouted: (await rpc.status({}, signal())).unrouted,
    notices: (await rpc.notices({}, signal())).notices,
    agents: agentList
      .parse(await location.request("/api/agent"))
      .data.map(({ id }) => id)
      .sort(),
  };
}

// OmO returned no hooks though omsago's plugin is active: the phase and the retained error say so,
// no hook is left unrouted, and neither a hook-set drift notice nor any of OmO's agents shows.
export function expectNoHooks({ phase, unrouted, notices, agents }: Startup): void {
  assert.equal(phase, "no-hooks");
  assert.deepEqual(unrouted, []);
  assert.deepEqual(
    notices
      .filter(({ noticeID }) => noticeID === noHooksNotice)
      .map(({ kind, variant }) => ({ kind, variant })),
    [{ kind: "no-hooks", variant: ToastVariant.Error }],
  );
  assert.ok(!notices.some(({ noticeID }) => noticeID === hookSetDrift), JSON.stringify(notices));
  assert.ok(agents.includes(own), JSON.stringify(agents));
  assert.deepEqual(
    agents.filter((id) => omoAgents.some((name) => id.toLowerCase().includes(name))),
    [],
  );
}

export function expectStarted({ phase, notices, agents }: Startup): void {
  assert.equal(phase, "started");
  assert.ok(!notices.some(({ noticeID }) => noticeID === noHooksNotice), JSON.stringify(notices));
  assert.ok(agents.includes(own), JSON.stringify(agents));
  assert.ok(
    agents.some((id) => id.toLowerCase().startsWith(OmoAgentName.Sisyphus)),
    JSON.stringify(agents),
  );
}
