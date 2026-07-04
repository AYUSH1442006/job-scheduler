const { nextRunFrom } = require("../src/lib/cron");

describe("nextRunFrom", () => {
  test("computes the next occurrence after a given date", () => {
    const from = new Date("2026-01-01T00:00:00Z");
    const next = nextRunFrom("0 * * * *", from); // top of every hour
    expect(next.toISOString()).toBe("2026-01-01T01:00:00.000Z");
  });

  test("throws on invalid cron expressions", () => {
    expect(() => nextRunFrom("not a cron")).toThrow();
  });
});
