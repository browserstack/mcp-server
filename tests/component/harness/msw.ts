/**
 * Component-test network layer. MSW intercepts axios (node http/https) and fetch in this process.
 *
 * - A request that no handler matches FAILS the test ("unknown URL = FAIL"), and it never
 *   leaves the process: the "error" strategy rejects it. A custom onUnhandledRequest
 *   callback would only record it, and MSW would then send it to the real host.
 * - Every request is recorded, so a case can check the host, the method and that no
 *   call was made (bad input).
 * - Telemetry rows go to the instrumentation endpoint. They are answered and not
 *   recorded, so cases see only the calls the tool makes.
 */
import { setupServer } from "msw/node";
import { http, HttpResponse, type RequestHandler } from "msw";

export const INSTRUMENTATION_URL = "https://api.browserstack.com/sdk/v1/event";

export interface RecordedCall {
  method: string;
  url: URL;
}

const calls: RecordedCall[] = [];
const unhandled: string[] = [];

const telemetry = http.post(INSTRUMENTATION_URL, () =>
  HttpResponse.json({ ok: true }),
);

export const mswServer = setupServer(telemetry);

mswServer.events.on("request:start", ({ request }) => {
  if (request.url === INSTRUMENTATION_URL) return;
  calls.push({ method: request.method, url: new URL(request.url) });
});

// In msw/node this fires for an unhandled request and the "error" strategy still rejects
// it (checked on msw 2.15: URL recorded, no hit on a local server). A custom
// onUnhandledRequest callback with print.error() records it too, but lets the request
// through to the real host, so it is not used.
mswServer.events.on("request:unhandled", ({ request }) => {
  unhandled.push(`${request.method} ${request.url}`);
});

/** Starts MSW for one test file. A URL with no mock is rejected and recorded for the row. */
export function startMsw(): void {
  mswServer.listen({ onUnhandledRequest: "error" });
}

export function stopMsw(): void {
  mswServer.close();
}

/** Clears the handlers and the recorded calls of the previous case. */
export function resetMsw(handlers: RequestHandler[] = []): void {
  mswServer.resetHandlers(telemetry, ...handlers);
  calls.length = 0;
  unhandled.length = 0;
}

export function recordedCalls(): readonly RecordedCall[] {
  return calls;
}

export function unhandledRequests(): readonly string[] {
  return unhandled;
}
