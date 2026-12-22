/**
 * api-traffic-shaper — the library entry point.
 *
 * Everything that can be used is exported from here; `shaper.ts` holds the
 * implementation and nothing else. The CLI in `cli.ts` is a caller of this
 * module, not a second copy of it.
 *
 *   import { TrafficShaper } from "api-traffic-shaper";
 *
 *   const shaper = new TrafficShaper({ capacity: 8, refillPerSecond: 4 });
 *   const slot = shaper.tryAcquire(1, Date.now());
 *   if (!slot.ok) await sleep(slot.waitMs);
 */

export {
  TrafficShaper,
  OverloadedError,
  sleep,
} from "./shaper";

export type { ShaperOptions, AcquireResult, ShaperStats } from "./shaper";

/** The released version, kept in step with `package.json`. */
export const VERSION = "1.0.0";

import { TrafficShaper } from "./shaper";
import type { ShaperOptions } from "./shaper";

/**
 * A shaper with the defaults spelled out once, for the common case: a small
 * burst, a modest sustained rate, and back-pressure instead of a growing queue.
 */
export function createShaper(options: Partial<ShaperOptions> & { refillPerSecond: number }): TrafficShaper {
  return new TrafficShaper({
    capacity: Math.max(1, Math.ceil(options.refillPerSecond)),
    queueDepth: 64,
    ...options,
  });
}
