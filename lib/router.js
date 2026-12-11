import { extractResetAt, isRetryable } from "./errors.js";
import { modelRef, modelRefString } from "./models.js";
import { normalizeOptions } from "./options.js";
import { createStateStore } from "./store.js";

// A user re-selecting the original model during its cooldown gets one probe
// request through, at most this often, so a provider-side reset (scheduled or
// instant) is noticed without waiting out `cooldown_seconds`.
const PROBE_INTERVAL_MS = 30_000;

export function createMappedFallbackRouter(ctx, rawOptions) {
  const options = normalizeOptions(rawOptions);
  const fallbackToOriginal = Object.fromEntries(
    Object.entries(options.mappings).map(([original, fallback]) => [fallback, original]),
  );
  const store = createStateStore(ctx.storage);
  const retrying = new Set();
  const activeOriginals = new Map();
  const activeRequested = new Map();
  const activeTargets = new Map();
  const lastProbeAt = new Map();
  const stepModels = new Map();

  function hasMapping(model) {
    return !!model && !!options.mappings[model];
  }

  function mappedOriginal(model) {
    if (hasMapping(model)) return model;
    return fallbackToOriginal[model];
  }

  function shouldRoute(requested) {
    return hasMapping(requested) || !!fallbackToOriginal[requested];
  }

  async function selectedModel(requested) {
    const original = mappedOriginal(requested);
    if (!original) return requested;
    const fallback = options.mappings[original];
    if (!fallback) return requested;
    const cooldown = await store.getModelCooldown(original);
    if (!cooldown) return original;
    if (
      requested === original &&
      Date.now() - (lastProbeAt.get(original) ?? cooldown.failedAt) >= PROBE_INTERVAL_MS
    ) {
      lastProbeAt.set(original, Date.now());
      return original;
    }
    return fallback;
  }

  function notify(title, message) {
    if (!options.notify_on_fallback) return;
    console.warn(`[model-fallback] ${title}: ${message}`);
  }

  function logRouteChange(sessionID, requested, target, original) {
    const previousRequested = activeRequested.get(sessionID);
    const previous = activeTargets.get(sessionID);
    activeRequested.set(sessionID, requested);
    activeTargets.set(sessionID, target);
    if (previous === target) return;
    if (!previous && requested === target) return;
    if (requested === target && previousRequested === previous) return;
    const isFallback = target !== original;
    notify(
      isFallback ? "Model Fallback" : "Model Recovered",
      previous ? `${previous} -> ${target}` : `Using ${target} instead of ${requested}`,
    );
  }

  /**
   * V1 `chat.message` -> V2 session `prompt` hook. Runs when a prompt is
   * submitted, before the model request is built. The context hook's `model`
   * field is readonly and core builds the request from its input anyway, so
   * writing it there never routed anything; switching the session model here
   * is what actually routes the current turn.
   */
  async function prompt(event) {
    const sessionID = event.sessionID;
    if (!sessionID) return;
    // SessionPrompt carries no model; the session's current selection does.
    const session = await ctx.session.get({ sessionID }).catch(() => undefined);
    const requested = modelRefString(session?.model);
    if (!requested || !shouldRoute(requested)) return;
    const original = mappedOriginal(requested);
    const target = await selectedModel(requested);
    if (!target) return;
    if (original) activeOriginals.set(sessionID, original);
    if (target !== requested) await switchSessionModel(sessionID, target).catch(() => {});
    logRouteChange(sessionID, requested, target, original);
  }

  async function switchSessionModel(sessionID, model) {
    if (!sessionID) return;
    const ref = modelRef(model);
    if (!ref) return;
    await ctx.session.switchModel({ sessionID, model: ref });
  }

  /**
   * V1 `session.error`/`session.status` handling -> V2 session `retry` hook.
   * A retryable failure on a mapped original sets the global cooldown, switches
   * the session to the fallback, and forces the retry so the next attempt runs
   * on the fallback model. When a cooldown is already active (another session
   * tripped it) the cooldown window is left untouched, but this session is
   * still switched and the retry still forced: without that, a session that
   * stayed on the original would sit out the provider's retry-after (or fail
   * outright for errors only this plugin treats as retryable) while the
   * fallback is ready. The cooldown ends at the provider's reported reset when
   * that comes before `cooldown_seconds`. Cooldown expiry, a successful probe,
   * or `/fallback-reset` routes requests back to the original through the
   * `prompt` hook.
   */
  async function retry(event) {
    const sessionID = event.sessionID;
    if (!sessionID || retrying.has(sessionID)) return;
    if (!isRetryable(event.error, options)) return;
    const requested = modelRefString(event.model);
    const original = mappedOriginal(requested);
    if (!original) return;
    if (requested !== original) {
      notify("Model Fallback Exhausted", `No mapped fallback left for ${original}`);
      return;
    }
    if (!(await store.getModelCooldown(original))) {
      const failedAt = Date.now();
      const configuredUntil = failedAt + options.cooldown_seconds * 1000;
      const resetAt = extractResetAt(event.error, failedAt);
      await store.setModelCooldown(
        original,
        event.error?.type ?? "retry",
        failedAt,
        resetAt && resetAt < configuredUntil ? resetAt : configuredUntil,
      );
    }
    retrying.add(sessionID);
    try {
      const fallback = options.mappings[original];
      activeOriginals.set(sessionID, original);
      await switchSessionModel(sessionID, fallback);
      event.decision = { retry: true, delay: options.retry_delay_ms ?? 0 };
      notify("Model Fallback", `${original} -> ${fallback} (${event.error?.type ?? "retry"})`);
    } finally {
      retrying.delete(sessionID);
    }
  }

  /**
   * V1 `event` handler -> V2 `ctx.event.subscribe` background loop.
   */
  async function event(event) {
    if (event?.type === "session.deleted") {
      const id = event?.data?.sessionID;
      if (id) {
        retrying.delete(id);
        activeOriginals.delete(id);
        activeRequested.delete(id);
        activeTargets.delete(id);
      }
      return;
    }
    if (event?.type === "session.step.started") {
      const model = modelRefString(event.data?.model);
      if (hasMapping(model)) stepModels.set(event.data.assistantMessageID, model);
      return;
    }
    if (event?.type === "session.step.failed") {
      stepModels.delete(event.data?.assistantMessageID);
      return;
    }
    if (event?.type === "session.step.ended") {
      const model = stepModels.get(event.data?.assistantMessageID);
      stepModels.delete(event.data?.assistantMessageID);
      if (!model || !(event.data?.tokens?.output > 0)) return;
      // A completed step on a cooling-down original means its limit has reset
      // (possibly early), so every session can use it again.
      if (await store.getModelCooldown(model)) {
        await store.clearModelCooldown(model);
        lastProbeAt.delete(model);
        notify("Model Recovered", `${model} answered again; cooldown cleared`);
      }
    }
  }

  /**
   * `/fallback-reset`: clear every cooldown (for example after buying or
   * receiving a usage reset) and move the session back to its original model.
   */
  async function reset(sessionID) {
    for (const original of Object.keys(options.mappings)) {
      await store.clearModelCooldown(original);
      lastProbeAt.delete(original);
    }
    if (!sessionID) return;
    const session = await ctx.session.get({ sessionID }).catch(() => undefined);
    const current = modelRefString(session?.model);
    const original = fallbackToOriginal[current];
    if (!original) return;
    await switchSessionModel(sessionID, original).catch(() => {});
    logRouteChange(sessionID, current, original, original);
  }

  async function setup() {
    const promptHook = await ctx.session.hook("prompt", (event) => prompt(event));
    const retryHook = await ctx.session.hook("retry", (event) => retry(event));
    const command = await ctx.command.transform((editor) => {
      editor.add({
        name: "fallback-reset",
        description: "Clear model fallback cooldowns after a usage limit reset",
        execute: ({ sessionID }) => reset(sessionID),
      });
    });
    const controller = new AbortController();
    const loop = (async () => {
      try {
        // Only deletions and step boundaries matter here; an unfiltered
        // subscription would receive every streaming delta just to be discarded.
        for await (const e of ctx.event.subscribe({
          signal: controller.signal,
          types: [
            "session.deleted",
            "session.step.started",
            "session.step.ended",
            "session.step.failed",
          ],
        })) {
          await event(e);
        }
      } catch (error) {
        if (!controller.signal.aborted)
          console.error("[model-fallback] event subscription failed", error);
      }
    })();
    return async () => {
      controller.abort();
      await loop.catch(() => {});
      await promptHook.dispose();
      await retryHook.dispose();
      await command.dispose();
    };
  }

  return {
    name: "mapped-fallback-router",
    setup,
    prompt,
    retry,
    event,
    reset,
  };
}
