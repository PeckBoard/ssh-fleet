// Component entry point (Peckboard plugin SDK): `handle(hook, payload)`
// returns the verdict JSON. The hook dispatch lives in lib.ts.

import { dispatch } from "./lib";

export function handle(hook: string, payload: string): string {
  let parsed: unknown = {};
  if (payload) {
    try {
      parsed = JSON.parse(payload);
    } catch (_e) {
      parsed = payload;
    }
  }
  return dispatch(hook, parsed ?? {});
}
