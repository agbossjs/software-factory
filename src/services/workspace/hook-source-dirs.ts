import { lstat, readFile } from "node:fs/promises";
import { join, posix } from "node:path";

/** lefthook's config files at a repository's root, every format and the local overrides. */
const LEFTHOOK_CONFIGS: readonly string[] = ["lefthook", "lefthook-local"].flatMap((base) =>
  [base, `.${base}`].flatMap((name) =>
    ["yml", "yaml", "json", "jsonc", "toml"].map((ext) => `${name}.${ext}`),
  ),
);

const KEYS = ["source_dir", "source_dir_local"] as const;

/** `source_dir` / `source_dir_local` of one config's text (YAML, TOML or JSON). */
function sourceDirsOf(text: string): string[] {
  const found: string[] = [];
  for (const key of KEYS) {
    const yaml = new RegExp(`^${key}\\s*:\\s*["']?([^"'#\\n]+?)["']?\\s*(?:#.*)?$`, "mu").exec(
      text,
    );
    const toml = new RegExp(`^${key}\\s*=\\s*["']([^"'\\n]+)["']`, "mu").exec(text);
    const json = new RegExp(`"${key}"\\s*:\\s*"([^"\\n]+)"`, "u").exec(text);
    for (const match of [yaml, toml, json]) {
      if (match?.[1] !== undefined) found.push(match[1].trim());
    }
  }
  return found;
}

/**
 * The hook directories a repository's lefthook config names (`source_dir`, `source_dir_local`),
 * as paths of the worktree root: lefthook runs what is there on the developer's machine, so they
 * are protected like `.lefthook`. A config that is a link is not read (the cage refuses links).
 */
export async function hookSourceDirs(worktreePath: string): Promise<readonly string[]> {
  const dirs = new Set<string>();
  for (const name of LEFTHOOK_CONFIGS) {
    const file = join(worktreePath, name);
    const stat = await lstat(file).catch(() => undefined);
    if (stat?.isFile() !== true) continue;
    for (const dir of sourceDirsOf(await readFile(file, "utf8"))) {
      const normalized = posix.normalize(dir.replaceAll("\\", "/")).replace(/\/+$/u, "");
      // a directory outside the worktree is not the cage's to protect
      if (normalized === "" || normalized === "." || normalized.startsWith("..")) continue;
      if (posix.isAbsolute(normalized)) continue;
      dirs.add(normalized.replace(/^\.\//u, ""));
    }
  }
  return [...dirs].sort();
}
