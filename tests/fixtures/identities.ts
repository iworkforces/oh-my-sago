export const DomainFixtureAgent = {
  Main: "bridge-fixture",
  ExplicitVariant: "bridge-explicit-variant",
  // Native definitions whose legacy overrides can select a variant or remove the agent.
  Seeded: {
    Control: "bridge-seeded-control",
    Unsupported: "bridge-seeded-unsupported",
    Steps: "bridge-seeded-steps",
    Permission: "bridge-seeded-permission",
    Disabled: "bridge-seeded-disabled",
  },
} as const;
