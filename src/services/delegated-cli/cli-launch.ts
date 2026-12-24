import { isAbsolute } from "node:path";
import { DelegatedCliKind, IsolationMode } from "../../config/factory-config.js";

/** One process to run: executable, arguments, the prompt for stdin, the directory and the environment. */
export interface CliLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Files opened read-only and handed to the process as fd 3, 4, … (a sandbox's seccomp program). */
  readonly inheritedFiles?: readonly string[];
  /** Told the process's pid as soon as it is spawned (a sandbox that follows the run's processes). */
  readonly onSpawn?: (pid: number) => void;
}

export interface LaunchRequest {
  readonly cli: DelegatedCliKind;
  readonly model: string | undefined;
  readonly prompt: string;
  readonly cwd: string;
  /** Where the session runs: a shell is a tool only inside a sandbox. */
  readonly isolation: IsolationMode;
  /** Overrides the executable by name (a test's fake CLI); default the CLI's own name. */
  readonly binaries?: Partial<Record<DelegatedCliKind, string>>;
}

const COMMON = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TMPDIR",
  "TERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
] as const;

/** Where each CLI keeps its own login: the variable names pass, the files are never read by us. */
const CONFIG_DIRS: Readonly<Record<DelegatedCliKind, readonly string[]>> = {
  [DelegatedCliKind.Claude]: ["CLAUDE_CONFIG_DIR"],
  [DelegatedCliKind.Codex]: ["CODEX_HOME"],
  [DelegatedCliKind.Agy]: ["AGY_CONFIG_DIR"],
};

/**
 * The environment of a delegated session: an allowlist. No provider key and no secret of the
 * factory reaches a vendor CLI (it finds its own saved login through `HOME`), and a relative
 * `PATH` entry is dropped so a binary planted in the worktree cannot shadow a tool.
 */
export function sessionEnv(
  source: NodeJS.ProcessEnv,
  cli: DelegatedCliKind,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [...COMMON, ...CONFIG_DIRS[cli]]) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  env["PATH"] = (source["PATH"] ?? "")
    .split(":")
    .filter((entry) => entry !== "" && isAbsolute(entry))
    .join(":");
  env["CI"] = "1";
  return env;
}

/** The file tools a delegated `claude` session has everywhere. */
const CLAUDE_FILE_TOOLS = ["Read", "Edit", "Write", "Grep", "Glob"] as const;

/** `claude`'s tools: the file tools, and `Bash` only where a sandbox holds the shell. */
export const claudeToolsFor = (isolation: IsolationMode): readonly string[] =>
  isolation === IsolationMode.HostPostCheck ? CLAUDE_FILE_TOOLS : [...CLAUDE_FILE_TOOLS, "Bash"];

const modelArgs = (model: string | undefined, flag: string): readonly string[] =>
  model === undefined || model === "" || model === "default" ? [] : [flag, model];

/** The command line of one delegated session, with the prompt on stdin. */
export function launchOf(request: LaunchRequest, source: NodeJS.ProcessEnv): CliLaunch {
  const base = { stdin: request.prompt, cwd: request.cwd, env: sessionEnv(source, request.cli) };
  const binary = request.binaries?.[request.cli] ?? request.cli;
  switch (request.cli) {
    case DelegatedCliKind.Claude: {
      const tools = claudeToolsFor(request.isolation).join(",");
      return {
        ...base,
        command: binary,
        args: [
          "-p",
          "--output-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          "acceptEdits",
          // the only tools the session has (--tools) and may use without asking (--allowedTools)
          "--tools",
          tools,
          "--allowedTools",
          tools,
          "--disallowedTools",
          `WebFetch,WebSearch,mcp__*${request.isolation === IsolationMode.HostPostCheck ? ",Bash" : ""}`,
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          // the checkout's own settings (.claude/settings*.json: hooks, apiKeyHelper, env) are
          // never read, and no hook of any source runs
          "--setting-sources",
          "user",
          "--settings",
          '{"disableAllHooks":true}',
          "--no-session-persistence",
          ...modelArgs(request.model, "--model"),
        ],
      };
    }
    case DelegatedCliKind.Codex:
      return {
        ...base,
        command: binary,
        args: [
          "exec",
          "--json",
          "--sandbox",
          "workspace-write",
          "--skip-git-repo-check",
          ...modelArgs(request.model, "--model"),
          "-",
        ],
      };
    case DelegatedCliKind.Agy:
      return {
        ...base,
        command: binary,
        args: [
          "-p",
          "--output-format",
          "stream-json",
          "--mode",
          "accept-edits",
          "--sandbox",
          "--disable-slash-commands",
          ...modelArgs(request.model, "--model"),
        ],
      };
  }
}
