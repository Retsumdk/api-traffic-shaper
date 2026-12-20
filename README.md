# api-traffic-shaper

Intelligent API traffic shaping with adaptive rate limiting and back-pressure

A token bucket that also listens to the server: it decides *when* a request may
leave, and a small AIMD controller decides *how fast* the bucket refills when the
upstream starts pushing back. TypeScript, zero runtime dependencies, every
behaviour tested against an injected clock.

## What it actually does

Two mechanisms, deliberately separate:

1. **The bucket** (`src/shaper.ts`) holds up to `capacity` tokens and refills at
   `refillPerSecond`. `tryAcquire(cost, now)` answers immediately — `ok` plus,
   when it refuses, the exact number of milliseconds to wait. `acquire(cost)`
   waits that long and retries once.
2. **The controller** (`observe(status, latencyMs, now)`) feeds a real response
   back in. A `429`, a `503`, or a latency above `slowMs` multiplies the rate by
   `decreaseFactor` (0.5 by default). After a full `cleanWindowMs` with no
   pressure, the rate grows by `increaseStep`, once per window, up to
   `maxPerSecond`. Same shape as TCP congestion control, for the same reason: it
   converges on the upstream's real limit instead of oscillating around it.

Waiting callers are bounded by `queueDepth` (64 by default). Beyond that the
shaper throws `OverloadedError` instead of growing a backlog — a saturated
upstream fails fast rather than timing out, which is the difference between a
retry storm and back-pressure.

## Why it exists

Retry logic written without a shared budget turns one `429` into a hundred:
every caller backs off independently, all of them return at once, and the
upstream sees a spike exactly when it asked for quiet. The bucket makes the
budget shared and explicit. The controller makes the budget *learn* — a shaper
with a fixed rate either throttles a healthy upstream or drowns a sick one.

## Use it

```ts
import { TrafficShaper, OverloadedError } from "./src/shaper";

const shaper = new TrafficShaper({ capacity: 10, refillPerSecond: 5 });

async function call(url: string) {
  await shaper.acquire(1);                    // waits, or throws OverloadedError
  const started = Date.now();
  const res = await fetch(url);
  shaper.observe(res.status, Date.now() - started);  // tunes the rate
  return res;
}
```

Run the demo — a five-request burst, a `429`, a slow response, a clean window,
and the queue shedding under load:

```bash
bun install
bun run examples/demo.ts
```

Real output from that script (capacity 5, 2 req/s start, 400 ms slow threshold):

```
t(ms)  status  latency  decision   rate  waitMs
    0       -        -  sent                2.0       0
    5     200       40  -> hold             2.0
  250       -        -  sent                2.0       0
  255     200       40  -> hold             2.0
  500       -        -  sent                2.0       0
  505     200       40  -> hold             2.0
  750       -        -  sent                2.0       0
  755     200       40  -> hold             2.0
 1000       -        -  sent                2.0       0
 1005     429       40  -> down             1.0
 1250       -        -  sent                1.0       0
 1255     200       40  -> hold             1.0
 1500       -        -  sent                1.0       0
 1505     200      900  -> down             0.5
 1750       -        -  throttled           0.5     736
 2736       -        -  sent                0.5       0
 2741     200       40  -> up               1.5
 2986       -        -  throttled           1.5     337
 3573       -        -  sent                1.5       0
 3578     200       40  -> hold             1.5
 3823       -        -  throttled           1.5     167

stats: {
  "rate": 1.5,
  "tokens": 0.751,
  "capacity": 5,
  "accepted": 9,
  "throttled": 3,
  "shed": 0,
  "decreases": 2,
  "increases": 1
}

queue of 1, two callers: shed: shaper is shedding load: 1 callers already waiting
```

The `429` halves 2.0 → 1.0/s, the 900 ms response halves it again to 0.5/s, the
refusal that follows names its exact wait (736 ms), and the first clean window
after that recovers to 1.5/s — one `increaseStep`, not a jump back to 2.0.

## Drive it with the CLI

`src/cli.ts` sends N requests at a URL and lets the shaper decide the pace. Against
a loopback server answering `200` in ~1 ms:

```bash
bun run src/cli.ts http://127.0.0.1:8791/ --count 6 --rate 2 --burst 2
```

```
[1] 200 2ms  rate 2.0/s hold
[2] 200 0ms  rate 2.0/s hold
[3] 200 1ms  rate 2.0/s hold
[4] 200 1ms  rate 3.0/s up
[5] 200 1ms  rate 3.0/s hold
[6] 200 1ms  rate 3.0/s hold

6 sent, 0 failed, 0 shed in 1.67s (avg 3.6 req/s, final rate 3/s, 0 down, 1 up)
```

The first two leave on the burst, the third waits for a token, and the rate
rises once — after a full clean second, as `cleanWindowMs` says. Aim the same
command at an endpoint that answers `429` every time and the six requests take
**4.00 s instead of 1.67 s**: the rate halves on the first refusal and then sits
on the 1/s floor, so `1 down, 0 up` is the whole transcript — the shaper stops
asking for more rather than retrying into the wall.

## Files

| File | What it is |
|---|---|
| `src/shaper.ts` | The bucket, the AIMD controller, `OverloadedError`, `stats()` — 221 lines, no dependencies |
| `tests/shaper.test.ts` | 12 tests: burst, refill, refusal arithmetic, cost > capacity, 429/503/slow-pressure, floor, ceiling, window restart, queue shed |
| `examples/demo.ts` | The trace above, reproduced with a fake clock |
| `src/cli.ts` | Sends N requests at a URL and prints the status, latency and the rate it settled on |
| `src/index.ts` | A pre-existing Commander CLI stub that prints its config; it does not call the shaper |

## Verified

```bash
bun install && bun test
```
`13 pass, 0 fail, 40 expect() calls` (the thirteenth test is `tests/index.test.ts`,
which only asserts that the CLI module loads and needs `commander` installed).

TypeScript only — there is no Python in this repository, despite what the
scaffold section below says.

## Limits

- The clock is injected but `acquire()` uses the real one; tests of waiting use
  real milliseconds, which is why the queue-shed test takes a second.
- One shaper is one budget in one process. Coordinating several processes needs
  a shared store, which this does not provide.
- `observe()` is a suggestion generator, not a governor: it never blocks a call
  the bucket already allowed.


## Features

- Production-ready code
- TypeScript/Python with full type safety
- Comprehensive error handling
- Built by Retsumdk

## Installation

```bash
git clone https://github.com/Retsumdk/api-traffic-shaper.git
cd api-traffic-shaper
bun install
```

## Usage

```bash
bun run src/index.ts --help
```

## Configuration

Create `config.json` (TypeScript) or `config.yaml` (Python) for custom settings.

## License

MIT License

---

Built by [Retsumdk](https://github.com/Retsumdk)
