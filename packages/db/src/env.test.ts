import { describe, expect, it } from "vitest";
import { authSecretProblem, intFromEnv } from "./env.js";

describe("intFromEnv", () => {
  it("uses the default when unset or empty, and parses whole numbers in range", () => {
    expect(intFromEnv("X", 7, 1, 10, {})).toBe(7);
    expect(intFromEnv("X", 7, 1, 10, { X: " " })).toBe(7);
    expect(intFromEnv("X", 7, 1, 10, { X: "3" })).toBe(3);
  });

  it("names the variable when the value is not usable", () => {
    expect(() => intFromEnv("SCHEDULER_TICK_MS", 1000, 100, 60_000, { SCHEDULER_TICK_MS: "1s" })).toThrow(/SCHEDULER_TICK_MS.*"1s"/);
    expect(() => intFromEnv("X", 7, 1, 10, { X: "2.5" })).toThrow();
    expect(() => intFromEnv("X", 7, 1, 10, { X: "11" })).toThrow();
  });
});

describe("authSecretProblem", () => {
  const strong = "a".repeat(64);
  it("lets the example secret through on localhost only", () => {
    expect(authSecretProblem("change-me-to-a-long-random-string", "http://localhost:3001")).toBeNull();
    expect(authSecretProblem("change-me-to-a-long-random-string", "https://monitor.example.com")).toMatch(/example value/);
  });

  it("requires a long secret on a real deployment", () => {
    expect(authSecretProblem("short", "https://monitor.example.com")).toMatch(/at least 32/);
    expect(authSecretProblem(strong, "https://monitor.example.com")).toBeNull();
    expect(authSecretProblem(strong, "not a url")).toMatch(/not a URL/);
  });
});
