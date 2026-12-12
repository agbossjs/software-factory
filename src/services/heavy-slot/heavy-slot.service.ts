import { Clock, Injectable, type InferEnv } from "@agboss/core";
import { minutes, seconds } from "@agboss/core/units";
import { factoryEnv } from "../../environments/factory.env.js";
import { HeavySlotTimeoutError } from "../../errors/factory-errors.js";
import { HeavySlotStore, type SlotLease } from "./heavy-slot.store.js";

/** What every heavy check of the factory (a project check, a test run) takes a slot under. */
export const HEAVY_SLOT_KEY = "factory:heavy-check";

const LEASE_MS = minutes(2);
const RENEW_EVERY = seconds(40);
const RETRY_EVERY = seconds(2);
const WAIT_AT_MOST = minutes(30);

/**
 * A semaphore for heavy commands: at most `maxHeavyChecks` run at once over the shared slot
 * store. A slot is a lease renewed while the work runs and released after it, so a process that
 * dies frees its slot when the lease ends.
 */
@Injectable({
  deps: [HeavySlotStore, Clock, factoryEnv],
  effect: "writes-idempotent",
  reason:
    "a slot is an expiring lease: releasing a freed one is a no-op, a repeated acquire takes another slot that expires",
})
export class HeavySlotService {
  constructor(
    private readonly store: HeavySlotStore,
    private readonly clock: Clock,
    private readonly settings: InferEnv<typeof factoryEnv>,
  ) {}

  /** Runs `work` holding a slot; the slot is renewed while it runs and always released. */
  async withSlot<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const slot = await this.#acquire(signal);
    const done = new AbortController();
    const renewing = this.#renew(slot, done.signal);
    try {
      return await work();
    } finally {
      done.abort();
      await renewing;
      await this.store.release(slot);
    }
  }

  async #acquire(signal: AbortSignal): Promise<SlotLease> {
    const giveUpAt = this.clock.now().getTime() + WAIT_AT_MOST;
    for (;;) {
      signal.throwIfAborted();
      const slot = await this.store.acquire(HEAVY_SLOT_KEY, this.settings.maxHeavyChecks, LEASE_MS);
      if (slot !== undefined) return slot;
      if (this.clock.now().getTime() >= giveUpAt) throw new HeavySlotTimeoutError(HEAVY_SLOT_KEY);
      await this.clock.sleep(RETRY_EVERY, signal);
    }
  }

  async #renew(slot: SlotLease, stop: AbortSignal): Promise<void> {
    for (;;) {
      await this.clock.sleep(RENEW_EVERY, stop);
      if (stop.aborted) return;
      if (!(await this.store.renew(slot, LEASE_MS))) return;
    }
  }
}
