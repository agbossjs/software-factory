import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { GitCommandError } from "../../errors/factory-errors.js";

const KEPT = ["LANG", "TMPDIR", "USER", "LOGNAME", "SystemRoot"] as const;

/**
 * The environment a git command of the factory runs with: no `GIT_*` of the caller (a
 * `GIT_DIR` or `GIT_INDEX_FILE` would point it at another repository), no relative `PATH` entry
 * (a `./git` in the target must not win), prompts off. The config scope is closed: no system and
 * no global config, and no `HOME` or `XDG_CONFIG_HOME` to find one through — only the repository's own
 * config (which the cage hashes and refuses code in) is read.
 */
export function sanitizedGitEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of KEPT) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  env["PATH"] = (source["PATH"] ?? "")
    .split(":")
    .filter((entry) => entry !== "" && isAbsolute(entry))
    .join(":");
  env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  env["GIT_ATTR_NOSYSTEM"] = "1";
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GIT_OPTIONAL_LOCKS"] = "0";
  // a replace ref or a graft would make git show other objects than the ones that are there
  env["GIT_NO_REPLACE_OBJECTS"] = "1";
  // a partial clone would fetch missing objects from a remote on any read
  env["GIT_NO_LAZY_FETCH"] = "1";
  // a bare repository is used only when named (--git-dir), never found in a tree
  env["GIT_CONFIG_COUNT"] = "1";
  env["GIT_CONFIG_KEY_0"] = "safe.bareRepository";
  env["GIT_CONFIG_VALUE_0"] = "explicit";
  env["GIT_GRAFT_FILE"] = "/dev/null";
  return env;
}

/** Options every factory git call carries: no hooks, no fsmonitor, no external protocols. */
export const SAFE_GIT_OPTIONS: readonly string[] = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "diff.external=",
  "-c",
  "core.pager=cat",
  "-c",
  "core.askPass=",
  "-c",
  "core.sshCommand=",
  "-c",
  "credential.helper=",
];

/** Flags of every `git diff` the factory runs: no external diff program, no textconv filter. */
export const SAFE_DIFF_FLAGS: readonly string[] = ["--no-ext-diff", "--no-textconv"];

/**
 * Runs `git <args>` in `cwd` and gives its stdout; a failure is a `GitCommandError`. `input`, when
 * given, is written to git's stdin (and stdin is closed), so git parses bytes the caller already
 * holds instead of opening a path again.
 */
export function runGit(cwd: string, args: readonly string[], input?: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    // git that stopped reading before the end has not parsed all the bytes: fail closed
    let stdinError: Error | undefined;
    const child = execFile(
      "git",
      [...SAFE_GIT_OPTIONS, ...args],
      { cwd, env: sanitizedGitEnv(process.env), maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (stdinError !== undefined) reject(new GitCommandError(args, stdinError.message));
        else if (error === null) resolve(stdout);
        else reject(new GitCommandError(args, stderr === "" ? error.message : stderr));
      },
    );
    if (input !== undefined) {
      child.stdin?.on("error", (cause: Error) => {
        stdinError = cause;
      });
      child.stdin?.end(input);
    }
  });
}
