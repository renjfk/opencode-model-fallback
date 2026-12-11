export function isRetryable(error, options) {
  const status = extractStatus(error);
  if (status && options.retry_on_errors.includes(status)) return true;
  const text = errorText(error).toLowerCase();
  return options.retryable_error_patterns.some((pattern) => {
    try {
      return new RegExp(pattern, "i").test(text);
    } catch {
      return text.includes(pattern.toLowerCase());
    }
  });
}

/**
 * Best-effort reset time (epoch ms) reported by a provider failure: a
 * `retryAfterMs` field, a `resetsAt` timestamp, or a "resets in ~N minutes" /
 * "retry after Ns" message. Returns undefined when the error names no reset.
 */
export function extractResetAt(error, now = Date.now()) {
  if (!error || typeof error !== "object") return undefined;
  const retryAfterMs = Number(error.retryAfterMs);
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return now + retryAfterMs;
  const text = errorText(error);
  const resetsAt = /"?resets_?at"?\s*[:=]\s*"([^"]+)"/i.exec(text)?.[1];
  const parsed = resetsAt ? Date.parse(resetsAt) : NaN;
  if (Number.isFinite(parsed) && parsed > now) return parsed;
  const resetsIn = /resets? in ~?\s*(\d+)\s*(second|sec|s|minute|min|m|hour|hr|h)\w*/i.exec(text);
  if (resetsIn) return now + Number(resetsIn[1]) * unitMs(resetsIn[2]);
  const retryAfter = /retry after\s*(\d+)\s*s/i.exec(text);
  if (retryAfter) return now + Number(retryAfter[1]) * 1_000;
  return undefined;
}

function unitMs(unit) {
  const u = unit.toLowerCase();
  if (u.startsWith("h")) return 3_600_000;
  if (u.startsWith("m")) return 60_000;
  return 1_000;
}

function extractStatus(error) {
  if (!error || typeof error !== "object") return undefined;
  const value = error.status ?? error.statusCode ?? error.code;
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

function errorText(error) {
  if (!error) return "";
  if (typeof error === "string") return error;
  if (error instanceof Error) return `${error.name} ${error.message}`;
  const parts = [];
  if (typeof error.type === "string") parts.push(error.type);
  if (typeof error.message === "string") parts.push(error.message);
  if (error.response?.body) parts.push(String(error.response.body));
  if (parts.length > 0) return parts.join(" ");
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
