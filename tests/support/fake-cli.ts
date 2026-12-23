import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** One step of a fake CLI's session. Paths are relative to the CLI's working directory. */
export type FakeStep =
  | { readonly emit: unknown }
  | { readonly write: string; readonly content: string }
  | { readonly writeAt: string; readonly content: string }
  | { readonly symlinkAt: string; readonly target: string }
  | { readonly sleep: number }
  | { readonly background: number }
  | { readonly daemon: number }
  | { readonly rewriteKeepingTimes: string; readonly content: string }
  | { readonly git: readonly string[] }
  | { readonly exit: number };

const SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const scenario = JSON.parse(fs.readFileSync(__filename + ".json", "utf8"));
const stdin = fs.readFileSync(0, "utf8");
if (scenario.log) fs.appendFileSync(scenario.log, JSON.stringify({ args: process.argv.slice(2), stdin, cwd: process.cwd(), env: Object.keys(process.env) }) + "\n");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  for (const step of scenario.steps) {
    if ("emit" in step) process.stdout.write((typeof step.emit === "string" ? step.emit : JSON.stringify(step.emit)) + "\n");
    else if ("write" in step) {
      const target = path.isAbsolute(step.write) ? step.write : path.join(process.cwd(), step.write);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, step.content);
    } else if ("writeAt" in step) {
      const target = path.join(scenario.worktree, step.writeAt);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, step.content);
    } else if ("symlinkAt" in step) {
      const link = path.join(scenario.worktree, step.symlinkAt);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(step.target, link);
    } else if ("rewriteKeepingTimes" in step) {
      const target = path.join(scenario.worktree, step.rewriteKeepingTimes);
      const before = fs.statSync(target);
      fs.writeFileSync(target, step.content);
      fs.utimesSync(target, before.atime, before.mtime);
    } else if ("sleep" in step) await wait(step.sleep);
    else if ("git" in step) execFileSync("git", step.git, { cwd: process.cwd(), stdio: "ignore" });
    else if ("daemon" in step) {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, " + step.daemon + ")"], { stdio: "ignore", detached: true });
      child.unref();
      if (scenario.pidFile) fs.writeFileSync(scenario.pidFile, String(child.pid));
    } else if ("background" in step) {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, " + step.background + ")"], { stdio: "ignore", detached: false });
      if (scenario.pidFile) fs.writeFileSync(scenario.pidFile, String(child.pid));
    } else if ("exit" in step) process.exit(step.exit);
  }
  process.exit(0);
})();
`;

export interface FakeCliOptions {
  readonly steps: readonly FakeStep[];
  /** Appended to with one JSON line per start: argv, stdin, cwd, the names of the environment. */
  readonly log?: string;
  readonly pidFile?: string;
  /** The worktree root: `writeAt` paths are relative to it, `write` paths to the CLI's working directory. */
  readonly worktree?: string;
}

/** An executable node script that plays the scenario: stands in for `claude`, `codex`, `agy` or `agboss`. */
export function fakeCli(dir: string, name: string, options: FakeCliOptions): string {
  const file = join(dir, name);
  writeFileSync(file, SCRIPT);
  chmodSync(file, 0o755);
  writeFileSync(`${file}.json`, JSON.stringify(options));
  return file;
}

/** The report a delegated session must end with, as the final fenced block. */
export const exitReportText = (summary = "done"): string =>
  [
    "All done.",
    "```json",
    JSON.stringify({
      summary,
      filesChanged: ["src/app.ts"],
      commandsRun: [],
      decisionsMade: [],
      surprisesOrBlockers: [],
      residualRisks: [],
    }),
    "```",
  ].join("\n");

/** The stream of a `claude -p` session that ends well: one tool call, then the result. */
export const claudeStream = (
  text: string,
  tokens = { input: 100, output: 20 },
): readonly FakeStep[] => [
  { emit: { type: "system", subtype: "init", tools: ["Edit"] } },
  {
    emit: {
      type: "assistant",
      message: {
        id: "msg_1",
        content: [
          { type: "tool_use", id: "tu_1", name: "Edit", input: { file_path: "src/app.ts" } },
        ],
        usage: { input_tokens: tokens.input, output_tokens: tokens.output },
      },
    },
  },
  {
    emit: {
      type: "result",
      subtype: "success",
      is_error: false,
      result: text,
      total_cost_usd: 0.01,
      usage: { input_tokens: tokens.input, output_tokens: tokens.output },
    },
  },
];
