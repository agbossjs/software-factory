import { Port } from "@agboss/core";

/** One slot taken under a key, held as a lease that expires by itself. */
export interface SlotLease {
  readonly key: string;
  readonly slotId: string;
  readonly holderId: string;
}

/**
 * Where heavy-check slots live: at most `maxSlots` leases under one key at a time, each expiring
 * by itself, so a slot of a process that died is free again after its lease. The calls mirror
 * `RateLimitRepository` (`acquire` / `renew` / `release`), which is what a cluster deployment
 * backs it with once core lets a service inject it.
 */
@Port({
  effect: "writes-idempotent",
  reason:
    "a lease expires by itself: taking one more takes another slot, releasing or renewing a gone one is a no-op",
})
export abstract class HeavySlotStore {
  /** A slot, or `undefined` while `maxSlots` valid leases hold the key. */
  abstract acquire(key: string, maxSlots: number, leaseMs: number): Promise<SlotLease | undefined>;
  /** Extends the lease; `false` when it expired and the place may be given away. */
  abstract renew(lease: SlotLease, leaseMs: number): Promise<boolean>;
  abstract release(lease: SlotLease): Promise<void>;
}
