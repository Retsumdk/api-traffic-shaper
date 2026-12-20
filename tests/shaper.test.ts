import { describe, test, expect } from "bun:test";
import { TrafficShaper, OverloadedError } from "../src/shaper";

const base = { capacity: 5, refillPerSecond: 2, minPerSecond: 1, maxPerSecond: 20 };

describe("token bucket", () => {
  test("a full bucket passes a burst of exactly capacity, then refuses", () => {
    const s = new TrafficShaper(base);
    for (let i = 0; i < 5; i++) expect(s.tryAcquire(1, 0).ok).toBe(true);
    const refused = s.tryAcquire(1, 0);
    expect(refused.ok).toBe(false);
    expect(refused.waitMs).toBe(500); // one token at 2/s
  });

  test("refusal carries the real wait for the requested cost", () => {
    const s = new TrafficShaper(base);
    s.tryAcquire(5, 0); // drain
    const refused = s.tryAcquire(3, 1000); // 1s later: +2 tokens, need 3
    expect(refused.ok).toBe(false);
    expect(refused.waitMs).toBe(500); // 1 token short at 2/s
  });

  test("tokens refill continuously and never exceed capacity", () => {
    const s = new TrafficShaper({ ...base, capacity: 10 });
    s.tryAcquire(10, 0);
    expect(s.tryAcquire(1, 1000).ok).toBe(true); // +2
    expect(s.tryAcquire(1, 10000).ok).toBe(true); // long idle, capped at 10
    expect(s.available).toBeLessThanOrEqual(10);
  });

  test("cost above capacity is refused, not queued forever", () => {
    const s = new TrafficShaper(base);
    const r = s.tryAcquire(6, 0);
    expect(r.ok).toBe(false);
    expect(r.waitMs).toBeGreaterThan(0);
  });
});

describe("AIMD controller", () => {
  test("a 429 halves the rate", () => {
    const s = new TrafficShaper({ ...base, refillPerSecond: 8 });
    expect(s.observe(429, 10).rate).toBe(4);
    expect(s.observe(429, 10).rate).toBe(2);
  });

  test("the rate does not fall below the floor", () => {
    const s = new TrafficShaper({ ...base, refillPerSecond: 4, minPerSecond: 2 });
    s.observe(503, 10);
    s.observe(503, 10);
    s.observe(503, 10);
    expect(s.currentRate).toBe(2);
  });

  test("slow responses count as pressure; client errors do not", () => {
    const s = new TrafficShaper({ ...base, refillPerSecond: 8, slowMs: 500 });
    expect(s.observe(200, 900).direction).toBe("down");
    expect(s.observe(404, 10).direction).toBe("hold");
    expect(s.observe(400, 10).direction).toBe("hold");
  });

  test("a clean window grows the rate, one step at a time, up to the ceiling", () => {
    const s = new TrafficShaper({
      ...base,
      refillPerSecond: 5,
      minPerSecond: 5,
      maxPerSecond: 7,
      increaseStep: 1,
      cleanWindowMs: 1000,
      decreaseFactor: 0.95,
    });
    // min === start, so no decrease is possible; growth is testable in isolation.
    // Growth is capped to one step per clean window, measured from the last
    // change — otherwise a caller that observes every 100 ms would climb to the
    // ceiling in under a second and call it a clean run.
    expect(s.observe(200, 10, 500).direction).toBe("hold"); // opens the window at 500
    expect(s.observe(200, 10, 1000).direction).toBe("hold"); // 500 ms clean, not enough
    expect(s.observe(200, 10, 1500).direction).toBe("up"); // 1000 ms clean
    expect(s.currentRate).toBe(6);
    expect(s.observe(200, 10, 2000).direction).toBe("hold"); // window restarted at 1500
    expect(s.observe(200, 10, 2500).direction).toBe("up"); // 1000 ms clean again
    expect(s.currentRate).toBe(7);
    expect(s.observe(200, 10, 4000).direction).toBe("hold"); // at ceiling
  });

  test("a pressure event restarts the clean window", () => {
    const s = new TrafficShaper({
      ...base,
      refillPerSecond: 10,
      minPerSecond: 1,
      maxPerSecond: 10,
      increaseStep: 1,
      cleanWindowMs: 1000,
      decreaseFactor: 0.5,
    });
    s.observe(429, 10, 100); // 5, window restarts at 100
    expect(s.observe(200, 10, 500).direction).toBe("hold");
    expect(s.observe(200, 10, 1100).direction).toBe("up"); // 1000 ms clean
    expect(s.currentRate).toBe(6);
  });

  test("stats report what happened", () => {
    const s = new TrafficShaper(base);
    s.tryAcquire(1, 0);
    s.tryAcquire(1, 0);
    s.observe(429, 10, 0);
    const st = s.stats();
    expect(st.accepted).toBe(2);
    expect(st.decreases).toBe(1);
    expect(st.rate).toBe(1); // 2 * 0.5, floor is 1
  });
});

describe("back-pressure", () => {
  test("acquire waits the computed time and then succeeds", async () => {
    const s = new TrafficShaper({ ...base, capacity: 1, refillPerSecond: 20 });
    expect((await s.acquire(1)).ok).toBe(true);
    const t0 = Date.now();
    const second = await s.acquire(1);
    expect(second.ok).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45);
  });

  test("beyond queueDepth the shaper sheds instead of piling up", async () => {
    const s = new TrafficShaper({ ...base, capacity: 1, refillPerSecond: 1, queueDepth: 1 });
    s.tryAcquire(1, Date.now());
    const held = s.acquire(1); // occupies the single queue slot
    await expect(s.acquire(1)).rejects.toBeInstanceOf(OverloadedError);
    await held;
    expect(s.stats().shed).toBe(1);
  });
});
