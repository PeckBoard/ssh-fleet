// Monotonic sequences kept in the plugin document store, for stable sortable
// host ids and activity-log keys without a clock.
//
// Several instances may allocate at once (manifest `concurrency` 4), so a
// read→increment→write counter alone could hand the same number to two of
// them. `claimSeq` therefore takes the counter only as a starting hint and
// claims the record's own key with the store's atomic put-if-absent, moving
// on to the next number when another instance got there first. The counter
// (`_meta/<name>`) is then raised to the claimed number; a racing writer may
// leave it a little behind, which only costs the next claim a retry.

import { storeGet, storePut, storePutIfAbsent } from "./host";

const META = "_meta";
const MAX_CLAIM_ATTEMPTS = 1000;

function current(name: string): number {
  const cur = storeGet(META, name);
  return typeof cur === "number" && isFinite(cur) ? cur : 0;
}

/// Claim the next free number `n` of sequence `name` by writing
/// `make(n)` under `key(n)` in `collection`; returns `n`.
export function claimSeq(name: string, collection: string, key: (n: number) => string, make: (n: number) => unknown): number {
  let n = current(name) + 1;
  for (let i = 0; i < MAX_CLAIM_ATTEMPTS; i++, n++) {
    if (storePutIfAbsent(collection, key(n), make(n))) {
      try {
        if (current(name) < n) storePut(META, name, n);
      } catch (_e) {
        // the hint is advisory: the next claim retries past taken keys
      }
      return n;
    }
  }
  throw new Error(`could not allocate a new ${name} entry`);
}
