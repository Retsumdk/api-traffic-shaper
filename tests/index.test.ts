import { describe, test, expect } from "bun:test";
describe("api-traffic-shaper", () => {
  test("module loads", async () => { const m = await import("./index"); expect(m).toBeDefined(); });
});
