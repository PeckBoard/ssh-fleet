// Cross-instance mutual exclusion for read→modify→write sequences on the
// plugin store. The manifest runs up to `concurrency` (4) instances of this
// plugin at once so one long SSH call never blocks the dashboard, terminal
// resolution or another agent; instances share no guest memory, so a lock
// rides on the host store's atomic put-if-absent (collection `locks`).
//
// A holder only runs a few store calls, never an SSH operation, so the
// lease is held for milliseconds. The TTL (60 s) only matters when an
// instance is killed at its deadline while holding one: the lease is then
// taken over after at most that long.

import { storeDelete, storePutIfAbsent } from "./host";

export const LOCKS = "locks";
export const LEASE_TTL_SECS = 60;
/// How long `withLease` keeps retrying a contended lease before giving up.
export const LEASE_WAIT_MS = 2000;
const LEASE_PAUSE_MS = 10;
const LEASE_MAX_ATTEMPTS = 200;

/// QuickJS has no timers; the pause between attempts is a short wait on the
/// wall clock. The runtime's epoch interruption keeps it from holding a
/// thread, and it only runs while another instance holds the same lease.
function pause(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // wait
  }
}

/// Run `f` while holding the lease `name`. When another instance holds it
/// for longer than `LEASE_WAIT_MS`, `onBusy` runs instead (never `f`
/// unlocked). A failed or denied lease call throws.
export function withLease<T>(name: string, f: () => T, onBusy: () => T): T {
  const deadline = Date.now() + LEASE_WAIT_MS;
  for (let attempt = 0; ; attempt++) {
    if (storePutIfAbsent(LOCKS, name, { at: Date.now() }, LEASE_TTL_SECS)) {
      try {
        return f();
      } finally {
        try {
          storeDelete(LOCKS, name);
        } catch (_e) {
          // the TTL frees it
        }
      }
    }
    if (attempt + 1 >= LEASE_MAX_ATTEMPTS || Date.now() >= deadline) return onBusy();
    pause(LEASE_PAUSE_MS);
  }
}

/// The lease that guards one host record.
export function hostLease(id: string): string {
  return "host:" + id;
}

export const BUSY_MSG = "another SSH Fleet update of this host is in flight — try again in a moment";
