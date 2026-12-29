import { AsyncLocalStorage } from "node:async_hooks";

/** Fields a tool call adds to its own telemetry row. */
export type CallExtras = Record<string, string | number | boolean | undefined>;

/**
 * The tool call in progress, as instrumentation keeps it. A module of its own, so code that
 * only adds a field to the row does not depend on the whole instrumentation module (which
 * many tests replace with a stub).
 */
export const callScope = new AsyncLocalStorage<{ extras?: CallExtras }>();

/**
 * Adds `extras` to the row of the tool call in progress. Outside a tool call it does
 * nothing, so shared code cannot post a stray row.
 */
export function recordOnCall(extras: CallExtras): void {
  const ctx = callScope.getStore();
  if (ctx) ctx.extras = { ...ctx.extras, ...extras };
}
