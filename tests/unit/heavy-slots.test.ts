import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HeavySlotTimeoutError } from "../../src/errors/factory-errors.js";
import { FileHeavySlotStore } from "../../src/services/heavy-slot/file-heavy-slot.store.js";
import { HeavySlotService } from "../../src/services/heavy-slot/heavy-slot.service.js";
import { scratchDir } from "../support/git-fixture.js";
import { RealClock, testSettings } from "../support/settings.js";

function expectDefined<T>(value: T | undefined): T {
  expect(value).toBeDefined();
  return value as T;
}

const setup = (max = 2) => {
  const settings = testSettings({
    slotsDir: join(scratchDir("sf-slots-"), "slots"),
    maxHeavyChecks: max,
  });
  const clock = new RealClock();
  const store = new FileHeavySlotStore(clock, settings);
  return { store, service: new HeavySlotService(store, clock, settings), settings };
};

describe("the file slot store", () => {
  it("hands out at most maxSlots leases, and a released one is free again", async () => {
    const { store } = setup();
    const a = await store.acquire("k", 2, 60_000);
    const b = await store.acquire("k", 2, 60_000);
    expect(a?.slotId).not.toBe(b?.slotId);
    expect(await store.acquire("k", 2, 60_000)).toBeUndefined();
    await store.release(expectDefined(a));
    expect(await store.acquire("k", 2, 60_000)).toBeDefined();
  });

  it("never grants one slot twice under a race", async () => {
    const { store } = setup();
    const grants = await Promise.all(
      Array.from({ length: 12 }, () => store.acquire("race", 3, 60_000)),
    );
    expect(grants.filter((grant) => grant !== undefined)).toHaveLength(3);
  });

  it("takes over an expired lease, and the old holder can no longer renew or release it", async () => {
    const { store } = setup(1);
    const old = await store.acquire("k", 1, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const next = await store.acquire("k", 1, 60_000);
    expect(next).toBeDefined();
    expect(await store.renew(expectDefined(old), 60_000)).toBe(false);
    await store.release(expectDefined(old));
    expect(await store.acquire("k", 1, 60_000)).toBeUndefined();
    expect(await store.renew(expectDefined(next), 60_000)).toBe(true);
  });

  it("keeps keys apart", async () => {
    const { store } = setup(1);
    expect(await store.acquire("one", 1, 60_000)).toBeDefined();
    expect(await store.acquire("two", 1, 60_000)).toBeDefined();
  });
});

describe("the heavy slot service", () => {
  it("runs at most maxHeavyChecks at once", async () => {
    const { service } = setup(2);
    let running = 0;
    let peak = 0;
    const work = async (): Promise<void> => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 30));
      running -= 1;
    };
    await Promise.all(
      Array.from({ length: 5 }, () => service.withSlot(new AbortController().signal, work)),
    );
    expect(peak).toBe(2);
  });

  it("releases its slot when the work fails, and gives the error back", async () => {
    const { service, store } = setup(1);
    await expect(
      service.withSlot(new AbortController().signal, () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    expect(await store.acquire("factory:heavy-check", 1, 60_000)).toBeDefined();
  });

  it("stops waiting when the run is cancelled", async () => {
    const { service, store } = setup(1);
    await store.acquire("factory:heavy-check", 1, 60_000);
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new Error("cancelled"));
    }, 50);
    await expect(service.withSlot(controller.signal, () => Promise.resolve(1))).rejects.toThrow(
      "cancelled",
    );
  });

  it("has an error for a wait that never ends", () => {
    expect(new HeavySlotTimeoutError("k").code).toBe("factory.heavy-slot-timeout");
  });
});
