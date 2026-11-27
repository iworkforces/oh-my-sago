export const DomainFixtureAgent = {
  Main: "bridge-fixture",
  ExplicitVariant: "bridge-explicit-variant",
  // Allows edits and asks before starting a subagent, so native calls reach the legacy hooks.
  NativeTools: "bridge-native-tools",
  // Native definitions whose legacy overrides can select a variant or remove the agent.
  Seeded: {
    Control: "bridge-seeded-control",
    Unsupported: "bridge-seeded-unsupported",
    Steps: "bridge-seeded-steps",
    Tuning: "bridge-seeded-tuning",
    Permission: "bridge-seeded-permission",
    Disabled: "bridge-seeded-disabled",
  },
} as const;

/** The patch the scripted provider sends the native `patch` tool, and the file it adds. */
export const DomainFixturePatch = {
  file: "native-patch.txt",
  text: "*** Begin Patch\n*** Add File: native-patch.txt\n+patched natively\n*** End Patch",
} as const;

/** A prompt OmO's think mode reads, which the user's `-high` agent model leaves without a variant. */
export const agentModelPrompt = "Think about the agent model.";
