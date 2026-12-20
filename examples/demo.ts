/**
 * A recorded minute of upstream traffic, replayed through the shaper.
 *
 * No network and no sleeping: the controller takes `now` explicitly, so the
 * same decisions print in the same order on every machine. Run it with
 * `bun run examples/demo.ts`.
 */
import { TrafficShaper, OverloadedError } from "../src/shaper";

const shaper = new TrafficShaper({
  capacity: 5,          // burst: five requests may leave at once
  refillPerSecond: 2,   // steady state: two requests a second
  minPerSecond: 0.5,
  maxPerSecond: 6,
  cleanWindowMs: 1000,
  increaseStep: 1,
  decreaseFactor: 0.5,
  slowMs: 400,
  queueDepth: 2,
});

let t = 0;
const tick = (ms: number) => (t += ms);

console.log("t(ms)  status  latency  decision   rate  waitMs");
for (let i = 0; i < 12; i++) {
  const r = shaper.tryAcquire(1, t);
  console.log(
    `${String(t).padStart(5)}  ${"-".padStart(6)}  ${"-".padStart(7)}  ${
      r.ok ? "sent" : "throttled"
    }`.padEnd(42) + `${r.rate.toFixed(1).padStart(5)}  ${String(r.waitMs).padStart(6)}`,
  );
  if (r.ok) {
    // The upstream answers a burst, then starts pushing back.
    const status = i === 4 ? 429 : i === 8 ? 200 : 200;
    const latency = i === 6 ? 900 : 40;
    const o = shaper.observe(status, latency, t + 5);
    console.log(`${String(t + 5).padStart(5)}  ${String(status).padStart(6)}  ${String(latency).padStart(7)}  ${
      "-> " + o.direction
    }`.padEnd(42) + o.rate.toFixed(1).padStart(5));
  } else {
    tick(r.waitMs);
  }
  tick(250);
}

const s = shaper.stats();
console.log("\nstats:", JSON.stringify(s, null, 2));

// Shedding: when the queue is full the shaper refuses instead of stacking.
const tight = new TrafficShaper({ capacity: 1, refillPerSecond: 1, queueDepth: 1 });
tight.tryAcquire(1, Date.now());
const first = tight.acquire(1);
const second = tight.acquire(1).catch((e) =>
  e instanceof OverloadedError ? `shed: ${e.message}` : String(e),
);
console.log("\nqueue of 1, two callers:", await second);
await first;
