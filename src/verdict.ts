// Shared response helpers: verdict envelopes and small HTTP wrappers. Pure —
// safe to import under vitest without a component host.

import { Verdict } from "peckboard-plugin-sdk";

/// A `skip` verdict.
export function skip(): string {
  return JSON.stringify(Verdict.skip());
}

/// An `allow` verdict carrying an MCP tool result value.
export function allow(value: unknown): string {
  return JSON.stringify(Verdict.allow(value));
}

/// A `cancel` verdict with a reason (an MCP tool error / refusal).
export function cancel(reason: string): string {
  return JSON.stringify(Verdict.cancel(reason));
}

/// Wrap a JSON value as an `allow` HTTP response.
export function jsonResponse(status: number, value: unknown): string {
  return allow({
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  });
}

/// Wrap an HTML body as an `allow` HTTP response.
export function htmlResponse(status: number, body: string): string {
  return allow({
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
    body,
  });
}

/// Stringify a caught error to a message string.
export function errMsg(e: unknown): string {
  if (e instanceof Error) {
    return e.message;
  }
  return String(e);
}
