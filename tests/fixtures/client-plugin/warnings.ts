const contractWarning = /^omsago: OmO's .+ does not match what this build expects$/;

/** The contract drift warnings the bridge logged since the fixture began recording, in order. */
export const contractWarnings: unknown[][] = [];

/**
 * Records the bridge's contract drift warnings from setup on, since the bridge says each once per
 * process, and still logs every other warning. Returns what restores the console.
 */
export function recordContractWarnings(): () => void {
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === "string" && contractWarning.test(args[0])) contractWarnings.push(args);
    else warn(...args);
  };
  return () => {
    console.warn = warn;
  };
}
