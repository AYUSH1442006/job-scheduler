const { computeRetryDelaySec } = require("../src/lib/retry");

describe("computeRetryDelaySec", () => {
  test("FIXED strategy always returns baseDelaySec", () => {
    const policy = { strategy: "FIXED", baseDelaySec: 30, maxDelaySec: 3600, multiplier: 2 };
    expect(computeRetryDelaySec(policy, 1)).toBe(30);
    expect(computeRetryDelaySec(policy, 5)).toBe(30);
  });

  test("LINEAR strategy grows by multiplier * attempt", () => {
    const policy = { strategy: "LINEAR", baseDelaySec: 10, maxDelaySec: 3600, multiplier: 5 };
    expect(computeRetryDelaySec(policy, 1)).toBe(15); // 10 + 1*5
    expect(computeRetryDelaySec(policy, 3)).toBe(25); // 10 + 3*5
  });

  test("EXPONENTIAL strategy doubles each attempt and respects the cap", () => {
    const policy = { strategy: "EXPONENTIAL", baseDelaySec: 10, maxDelaySec: 100, multiplier: 2 };
    expect(computeRetryDelaySec(policy, 1)).toBe(10);  // 10 * 2^0
    expect(computeRetryDelaySec(policy, 2)).toBe(20);  // 10 * 2^1
    expect(computeRetryDelaySec(policy, 3)).toBe(40);  // 10 * 2^2
    expect(computeRetryDelaySec(policy, 5)).toBe(100); // 160 capped at 100
  });

  test("falls back to a default when no policy is attached", () => {
    expect(computeRetryDelaySec(null, 1)).toBe(30);
  });
});
