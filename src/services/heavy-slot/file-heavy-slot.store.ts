import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AllowAmbientEffects, Clock, Injectable, type InferEnv } from "@agboss/core";
import { factoryEnv } from "../../environments/factory.env.js";
import { HeavySlotStore, type SlotLease } from "./heavy-slot.store.js";

const UNREADABLE_AFTER_MS = 60_000;

interface LockBody {
  readonly holderId: string;
  readonly expiresAt: number;
}

const isCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;

function bodyOf(text: string): LockBody | undefined {
  try {
    const value = JSON.parse(text) as Partial<LockBody>;
    return typeof value.holderId === "string" && typeof value.expiresAt === "number"
      ? { holderId: value.holderId, expiresAt: value.expiresAt }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Slots of one machine, as lock files in a directory (`<slotsDir>/<key>/slot-<n>.lock`): created
 * with `wx` (atomic), an expired one is taken over by renaming it away first, so two processes
 * never both win the same file. Several machines need a shared store instead (a database).
 */
@Injectable({
  deps: [Clock, factoryEnv],
  effect: "writes-idempotent",
  reason:
    "a slot is a lock file with an expiry: a release of a missing file and a renew of a lost lease are no-ops",
  injectAs: [HeavySlotStore],
})
@AllowAmbientEffects({ reason: "keeps the slots as lock files on this machine's disk" })
export class FileHeavySlotStore implements HeavySlotStore {
  constructor(
    private readonly clock: Clock,
    private readonly settings: InferEnv<typeof factoryEnv>,
  ) {}

  async acquire(key: string, maxSlots: number, leaseMs: number): Promise<SlotLease | undefined> {
    const directory = this.#directory(key);
    await mkdir(directory, { recursive: true });
    const holderId = randomUUID();
    for (let n = 0; n < maxSlots; n += 1) {
      const path = join(directory, `slot-${String(n)}.lock`);
      if (
        (await this.#create(path, holderId, leaseMs)) ||
        ((await this.#takeOverExpired(path)) && (await this.#create(path, holderId, leaseMs)))
      ) {
        return { key, slotId: String(n), holderId };
      }
    }
    return undefined;
  }

  async renew(lease: SlotLease, leaseMs: number): Promise<boolean> {
    const path = this.#path(lease);
    const current = await this.#read(path);
    if (current?.holderId !== lease.holderId || current.expiresAt <= this.clock.now().getTime())
      return false;
    const next = `${path}.${randomUUID()}.tmp`;
    await writeFile(next, this.#body(lease.holderId, leaseMs));
    await rename(next, path);
    return true;
  }

  async release(lease: SlotLease): Promise<void> {
    const path = this.#path(lease);
    if ((await this.#read(path))?.holderId === lease.holderId) {
      await unlink(path).catch((error: unknown) => {
        if (!isCode(error, "ENOENT")) throw error;
      });
    }
  }

  #directory(key: string): string {
    return join(this.settings.slotsDir, key.replace(/[^A-Za-z0-9_-]/gu, "_"));
  }

  #path(lease: SlotLease): string {
    return join(this.#directory(lease.key), `slot-${lease.slotId}.lock`);
  }

  #body(holderId: string, leaseMs: number): string {
    return JSON.stringify({ holderId, expiresAt: this.clock.now().getTime() + leaseMs });
  }

  async #read(path: string): Promise<LockBody | undefined> {
    try {
      return bodyOf(await readFile(path, "utf8"));
    } catch (error) {
      if (isCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  async #create(path: string, holderId: string, leaseMs: number): Promise<boolean> {
    try {
      await writeFile(path, this.#body(holderId, leaseMs), { flag: "wx" });
      return true;
    } catch (error) {
      if (isCode(error, "EEXIST")) return false;
      throw error;
    }
  }

  /** Past its expiry; a lock file nobody can read is expired once it is older than a minute (a writer that died). */
  async #isExpired(path: string): Promise<boolean> {
    const now = this.clock.now().getTime();
    try {
      const body = bodyOf(await readFile(path, "utf8"));
      if (body !== undefined) return body.expiresAt <= now;
      return now - (await stat(path)).mtimeMs > UNREADABLE_AFTER_MS;
    } catch (error) {
      if (isCode(error, "ENOENT")) return false;
      throw error;
    }
  }

  /**
   * Frees the file when its lease is over: renamed away first (only one process can), then checked
   * once more — a lease renewed or replaced between the read and the rename is put back.
   */
  async #takeOverExpired(path: string): Promise<boolean> {
    if (!(await this.#isExpired(path))) return false;
    const grave = `${path}.${randomUUID()}.dead`;
    try {
      await rename(path, grave);
    } catch (error) {
      if (isCode(error, "ENOENT")) return false;
      throw error;
    }
    const moved = bodyOf(await readFile(grave, "utf8").catch(() => ""));
    if (moved !== undefined && moved.expiresAt > this.clock.now().getTime()) {
      // not the lease we saw: someone renewed or replaced it in between; give it back unless taken
      await link(grave, path).catch((error: unknown) => {
        if (!isCode(error, "EEXIST")) throw error;
      });
      await unlink(grave);
      return false;
    }
    await unlink(grave).catch(() => undefined);
    return true;
  }
}
