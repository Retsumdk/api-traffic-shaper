/**
 * api-traffic-shaper — a token bucket that also listens to the server.
 *
 * Two mechanisms, deliberately separate:
 *
 *  1. A token bucket decides *when* a request may leave. Burst capacity is
 *     explicit, the sustained rate refills continuously, and every refusal
 *     carries the exact number of milliseconds to wait.
 *  2. An AIMD controller decides *how fast* the bucket refills. A 429, a 503
 *     or a latency spike halves the rate; a clean window adds a token a second
 *     back, up to a ceiling. This is the same shape TCP congestion control
 *     uses, for the same reason: it converges instead of oscillating.
 *
 * The clock is injected (`now` in ms), so every behaviour below is testable
 * without sleeping.
 */

export interface ShaperOptions {
  /** Burst size in tokens. Also the bucket's ceiling. */
  capacity: number;
  /** Starting sustained rate, tokens per second. */
  refillPerSecond: number;
  /** Floor the AIMD controller will not go below. Default 1. */
  minPerSecond?: number;
  /** Ceiling the AIMD controller will not exceed. Default: 10x start. */
  maxPerSecond?: number;
  /** Callers allowed to wait at once before the shaper sheds load. Default 64. */
  queueDepth?: number;
  /** Rate multiplier applied on pressure. Default 0.5. */
  decreaseFactor?: number;
  /** Tokens per second added after a clean window. Default 1. */
  increaseStep?: number;
  /** Clean time required before the rate grows. Default 5000 ms. */
  cleanWindowMs?: number;
  /** A response slower than this counts as pressure. Default 2000 ms. */
  slowMs?: number;
}

export interface AcquireResult {
  ok: boolean;
  /** Milliseconds to wait before this cost can be taken. 0 when ok. */
  waitMs: number;
  /** The refill rate in force for this decision. */
  rate: number;
}

export class OverloadedError extends Error {
  readonly code = "OVERLOADED";
  constructor(public readonly queueDepth: number) {
    super(`shaper is shedding load: ${queueDepth} callers already waiting`);
    this.name = "OverloadedError";
  }
}

export interface ShaperStats {
  rate: number;
  tokens: number;
  capacity: number;
  accepted: number;
  throttled: number;
  shed: number;
  decreases: number;
  increases: number;
}

export class TrafficShaper {
  readonly capacity: number;
  readonly minPerSecond: number;
  readonly maxPerSecond: number;
  readonly queueDepth: number;
  readonly decreaseFactor: number;
  readonly increaseStep: number;
  readonly cleanWindowMs: number;
  readonly slowMs: number;

  private rate: number;
  private tokens: number;
  private lastRefill: number;
  private windowStart: number | null = null;
  private accepted = 0;
  private throttled = 0;
  private shed = 0;
  private decreases = 0;
  private increases = 0;
  private waiting = 0;

  constructor(opts: ShaperOptions) {
    if (!(opts.capacity > 0)) throw new RangeError("capacity must be > 0");
    if (!(opts.refillPerSecond > 0)) throw new RangeError("refillPerSecond must be > 0");
    this.capacity = opts.capacity;
    this.rate = opts.refillPerSecond;
    this.minPerSecond = opts.minPerSecond ?? 1;
    this.maxPerSecond = opts.maxPerSecond ?? opts.refillPerSecond * 10;
    this.queueDepth = opts.queueDepth ?? 64;
    this.decreaseFactor = clamp(opts.decreaseFactor ?? 0.5, 0.05, 0.95);
    this.increaseStep = Math.max(0, opts.increaseStep ?? 1);
    this.cleanWindowMs = Math.max(0, opts.cleanWindowMs ?? 5000);
    this.slowMs = opts.slowMs ?? 2000;
    this.tokens = opts.capacity;
    this.lastRefill = 0;
  }

  /** Refill up to `now`, then report whether `cost` tokens are available. */
  tryAcquire(cost = 1, now = Date.now()): AcquireResult {
    if (!(cost > 0)) throw new RangeError("cost must be > 0");
    this.refill(now);
    if (this.tokens >= cost) {
      this.tokens -= cost;
      this.accepted += 1;
      return { ok: true, waitMs: 0, rate: this.rate };
    }
    this.throttled += 1;
    const deficit = cost - this.tokens;
    return { ok: false, waitMs: Math.ceil((deficit / this.rate) * 1000), rate: this.rate };
  }

  /**
   * Take a token, waiting if one is not ready. Waiting callers are bounded by
   * `queueDepth`; beyond that the shaper throws instead of growing a backlog,
   * which is what makes a saturated upstream fail fast rather than time out.
   */
  async acquire(cost = 1, delay: (ms: number) => Promise<void> = sleep): Promise<AcquireResult> {
    let result = this.tryAcquire(cost);
    if (result.ok) return result;
    if (this.waiting >= this.queueDepth) {
      this.shed += 1;
      throw new OverloadedError(this.waiting);
    }
    this.waiting += 1;
    try {
      // One wait per refusal, then one more attempt: a caller waiting in a
      // shortened bucket should not be retried forever while the rate drops.
      await delay(result.waitMs);
      result = this.tryAcquire(cost);
      return result;
    } finally {
      this.waiting -= 1;
    }
  }

  /**
   * Feed an upstream response back in. `status` is the HTTP status; `latencyMs`
   * is how long it took. Pressure means: rate limiting, upstream unavailable,
   * or a response slow enough to suggest it is about to be.
   */
  observe(status: number, latencyMs = 0, now = Date.now()): { rate: number; direction: "down" | "up" | "hold" } {
    const pressure = status === 429 || status === 503 || latencyMs > this.slowMs;
    if (pressure) {
      this.windowStart = now;
      const next = clamp(this.rate * this.decreaseFactor, this.minPerSecond, this.maxPerSecond);
      const moved = next < this.rate;
      if (moved) {
        this.refill(now);
        this.rate = next;
        this.decreases += 1;
      }
      return { rate: this.rate, direction: moved ? "down" : "hold" };
    }
    if (status >= 400) return { rate: this.rate, direction: "hold" };
    // The window opens on the first clean answer: a rate that has just been
    // configured has not been clean for anything yet, so it must not grow.
    if (this.windowStart === null) {
      this.windowStart = now;
      return { rate: this.rate, direction: "hold" };
    }
    const cleanFor = now - this.windowStart;
    if (cleanFor >= this.cleanWindowMs && this.rate < this.maxPerSecond) {
      this.refill(now);
      this.rate = Math.min(this.maxPerSecond, this.rate + this.increaseStep);
      this.windowStart = now;
      this.increases += 1;
      return { rate: this.rate, direction: "up" };
    }
    return { rate: this.rate, direction: "hold" };
  }

  get currentRate(): number {
    return this.rate;
  }

  get available(): number {
    return this.tokens;
  }

  stats(): ShaperStats {
    return {
      rate: round(this.rate),
      tokens: round(this.tokens),
      capacity: this.capacity,
      accepted: this.accepted,
      throttled: this.throttled,
      shed: this.shed,
      decreases: this.decreases,
      increases: this.increases,
    };
  }

  /** Reset counters without touching the bucket or the rate. */
  resetCounters(): void {
    this.accepted = this.throttled = this.shed = this.decreases = this.increases = 0;
  }

  private refill(now: number): void {
    if (now <= this.lastRefill) return;
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.rate);
    this.lastRefill = now;
  }
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function sleep(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}
