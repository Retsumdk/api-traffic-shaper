#!/usr/bin/env bun
/**
 * Send N requests at a target and let the shaper decide the pace.
 *
 * The shaper throttles before the request leaves and then learns from what
 * comes back: a 429 or a slow reply lowers the rate, a clean second raises it.
 *
 *   bun run src/cli.ts https://httpbin.org/status/200 --count 12 --rate 4 --burst 4
 */
import { TrafficShaper, OverloadedError } from "./shaper";

interface Args {
  url: string;
  count: number;
  rate: number;
  burst: number;
  max: number;
  quiet: boolean;
}

function parse(argv: string[]): Args {
  const positional = argv.filter((a) => !a.startsWith("--"));
  const flag = (name: string, fallback: number): number => {
    const i = argv.indexOf(`--${name}`);
    if (i === -1 || !argv[i + 1]) return fallback;
    const n = Number(argv[i + 1]);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
    return n;
  };
  const url = positional[0];
  if (!url) {
    console.error("usage: bun run src/cli.ts <url> [--count N] [--rate N] [--burst N] [--max N] [--quiet]");
    process.exit(2);
  }
  return {
    url,
    count: flag("count", 10),
    rate: flag("rate", 2),
    burst: flag("burst", 4),
    max: flag("max", 12),
    quiet: argv.includes("--quiet"),
  };
}

const args = parse(process.argv.slice(2));
const shaper = new TrafficShaper({
  capacity: args.burst,
  refillPerSecond: args.rate,
  maxPerSecond: args.max,
  cleanWindowMs: 1000,
  increaseStep: 1,
});

const started = Date.now();
let sent = 0;
let failed = 0;
let shed = 0;

for (let i = 0; i < args.count; i++) {
  let result;
  try {
    result = await shaper.acquire(1);
  } catch (err) {
    if (err instanceof OverloadedError) {
      shed++;
      if (!args.quiet) console.log(`[${i + 1}] shed — ${err.message}`);
      continue;
    }
    throw err;
  }
  if (!result.ok) {
    failed++;
    continue;
  }
  sent++;
  const t0 = Date.now();
  try {
    const res = await fetch(args.url, { signal: AbortSignal.timeout(10_000) });
    const latency = Date.now() - t0;
    const verdict = shaper.observe(res.status, latency);
    if (!args.quiet) {
      console.log(
        `[${i + 1}] ${res.status} ${latency}ms  rate ${verdict.rate.toFixed(1)}/s ${verdict.direction}`,
      );
    }
  } catch (err) {
    shaper.observe(503, Date.now() - t0);
    failed++;
    if (!args.quiet) console.log(`[${i + 1}] network error — ${(err as Error).message}`);
  }
}

const elapsed = (Date.now() - started) / 1000;
const stats = shaper.stats();
console.log(
  `\n${sent} sent, ${failed} failed, ${shed} shed in ${elapsed.toFixed(2)}s ` +
    `(avg ${(sent / Math.max(elapsed, 0.001)).toFixed(1)} req/s, final rate ${stats.rate}/s, ` +
    `${stats.decreases} down, ${stats.increases} up)`,
);
if (failed > 0 || shed > 0) process.exitCode = 1;
