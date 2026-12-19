import { describe, it, expect } from "vitest";
import { subagents } from "@core/builtin/subagents.js";
import { EDIT_TOOL_NAME, WRITE_TOOL_NAME } from "@core/constants/tools.js";

// The read-only built-ins blacklist by name, so every tool that can write has
// to be listed.
describe("read-only built-in subagents", () => {
  for (const name of ["Explore", "Plan"]) {
    it(`${name} cannot edit or write`, () => {
      const body = Object.values(subagents).find((b) =>
        b.includes(`\nname: ${name}\n`),
      );
      expect(body).toBeDefined();
      const line = body!
        .split("\n")
        .find((l) => l.startsWith("disallowedTools:"));
      expect(line).toBeDefined();
      expect(line).toContain(EDIT_TOOL_NAME);
      expect(line).toContain(WRITE_TOOL_NAME);
    });
  }
});
