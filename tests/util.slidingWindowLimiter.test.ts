import { describe, expect, it } from "vitest";
import { SlidingWindowLimiter } from "../src/util/slidingWindowLimiter.js";

describe("SlidingWindowLimiter", () => {
  it("refuses the hit after the limit with retryAfterSec and admits after the window", () => {
    const limiter = new SlidingWindowLimiter(60_000);
    expect(limiter.take("k", 2, 1_000)).toEqual({ ok: true });
    expect(limiter.take("k", 2, 10_000)).toEqual({ ok: true });
    expect(limiter.take("k", 2, 20_000)).toEqual({ ok: false, retryAfterSec: 41 });
    expect(limiter.take("other", 2, 20_000)).toEqual({ ok: true });
    expect(limiter.take("k", 2, 61_000)).toEqual({ ok: true });
  });

  it("reports at least one second", () => {
    const limiter = new SlidingWindowLimiter(1_000);
    limiter.take("k", 1, 0);
    expect(limiter.take("k", 1, 999)).toEqual({ ok: false, retryAfterSec: 1 });
  });

  it("prunes expired keys once per window", () => {
    const limiter = new SlidingWindowLimiter(1_000);
    limiter.take("a", 1, 0);
    limiter.take("b", 1, 0);
    limiter.take("c", 1, 5_000);
    const hits = (limiter as unknown as { hits: Map<string, number[]> }).hits;
    expect([...hits.keys()]).toEqual(["c"]);
  });
});
