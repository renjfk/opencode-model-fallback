import { expect, test } from "vitest";

import { extractResetAt, isRetryable } from "../lib/errors.js";
import { normalizeOptions } from "../lib/options.js";

test("default retryable error pattern only matches rate limit text", () => {
  const options = normalizeOptions();

  expect(options.retryable_error_patterns).toEqual(["rate.?limit"]);
  expect(isRetryable("rate limit exceeded", options)).toBe(true);
  expect(isRetryable("rate-limit exceeded", options)).toBe(true);
  expect(isRetryable("rate_limit exceeded", options)).toBe(true);
  expect(isRetryable("too many requests", options)).toBe(false);
});

test("extractResetAt reads retryAfterMs, reset timestamps and reset wording", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");

  expect(extractResetAt({ retryAfterMs: 5_000 }, now)).toBe(now + 5_000);
  expect(
    extractResetAt(
      { message: "limit", response: { body: '{"resetsAt":"2026-01-01T01:00:00Z"}' } },
      now,
    ),
  ).toBe(now + 3_600_000);
  expect(extractResetAt({ message: "Limit reached. Resets in ~15 minutes." }, now)).toBe(
    now + 900_000,
  );
  expect(extractResetAt({ message: "Retry after 30s." }, now)).toBe(now + 30_000);
  expect(extractResetAt({ message: "rate limit" }, now)).toBeUndefined();
});
