import { describe, test, expect } from "bun:test";
import * as api from "../src/index";

describe("api-traffic-shaper (public entry point)", () => {
  test("the package exports the shaper, its error, and a factory", () => {
    expect(typeof api.TrafficShaper).toBe("function");
    expect(typeof api.OverloadedError).toBe("function");
    expect(typeof api.createShaper).toBe("function");
    expect(typeof api.sleep).toBe("function");
    expect(api.VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("createShaper defaults the burst to the sustained rate", () => {
    const shaper = api.createShaper({ refillPerSecond: 4.5 });
    expect(shaper.capacity).toBe(5);
    expect(shaper.queueDepth).toBe(64);
  });

  test("a fresh shaper admits a burst and then asks the caller to wait", () => {
    const shaper = api.createShaper({ refillPerSecond: 2, capacity: 2 });
    const now = 1_000;
    expect(shaper.tryAcquire(1, now).ok).toBe(true);
    expect(shaper.tryAcquire(1, now).ok).toBe(true);
    const refused = shaper.tryAcquire(1, now);
    expect(refused.ok).toBe(false);
    expect(refused.waitMs).toBeGreaterThan(0);
  });

  test("an explicit option wins over the factory default", () => {
    const shaper = api.createShaper({ refillPerSecond: 2, capacity: 9, queueDepth: 1 });
    expect(shaper.capacity).toBe(9);
    expect(shaper.queueDepth).toBe(1);
  });
});
