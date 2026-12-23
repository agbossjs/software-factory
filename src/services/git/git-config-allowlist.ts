/**
 * The repository config keys the factory lets git read: plain settings that neither run a program,
 * nor read more config, nor move the worktree, the gitdir or the object store. Any other key —
 * known or not — refuses the repository, so a key git adds tomorrow is refused until it is
 * reviewed here. Names are as `git config --list` prints them: section and variable lower-cased,
 * the subsection (between them) as written.
 */
const PLAIN_KEYS: ReadonlySet<string> = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
  "core.autocrlf",
  "core.eol",
  "extensions.objectformat",
  "extensions.worktreeconfig",
  "user.name",
  "user.email",
]);

/** `<section>.<subsection>.<variable>` keys allowed for any subsection name. */
const PLAIN_SUBSECTION_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["remote", new Set(["url", "fetch"])],
  ["branch", new Set(["remote", "merge"])],
]);

/** Whether git may read the config key `name` (as `git config --list` prints it). */
export function isPlainGitConfigKey(name: string): boolean {
  if (PLAIN_KEYS.has(name)) return true;
  const firstDot = name.indexOf(".");
  const lastDot = name.lastIndexOf(".");
  // a subsection is what stands between the first and the last dot, and it may not be empty
  if (firstDot < 1 || lastDot - firstDot < 2) return false;
  // a Map: a section named like a prototype property (`constructor`, `__proto__`) is just unknown
  const variables = PLAIN_SUBSECTION_KEYS.get(name.slice(0, firstDot));
  return variables?.has(name.slice(lastDot + 1)) ?? false;
}
