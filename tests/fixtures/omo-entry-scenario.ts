import assert from "node:assert/strict";

// Loaded any other way, OmO comes as it is published, without the marks of omsago's changes.
await import("../../src/index.js");
const omo = await import("oh-my-opencode");
assert.ok(
  Object.keys(omo).some((name) => name.startsWith("omsago")),
  "omsago's module must have loaded OmO",
);
