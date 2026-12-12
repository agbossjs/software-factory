import { ForbiddenCliCommandError } from "../../errors/factory-errors.js";

export type CliAccess = "read" | "write";

/** A command of the `agboss` CLI the factory may run: its leading words, and flags it must carry. */
interface Allowed {
  readonly words: readonly string[];
  readonly access: CliAccess;
  readonly flags?: readonly string[];
}

/** What a human alone decides: the factory never signs, approves, deprecates or touches a holdout. */
const BANNED: readonly (readonly string[])[] = [
  ["eval", "approve"],
  ["eval", "deprecate"],
  ["signers"],
  ["holdout"],
  ["eval", "holdout"],
];

const ALLOWED: readonly Allowed[] = [
  { words: ["check"], access: "read" },
  { words: ["describe"], access: "read" },
  { words: ["explain"], access: "read" },
  { words: ["gate", "check"], access: "read" },
  { words: ["eval", "surfaces"], access: "read" },
  { words: ["eval", "plan"], access: "read" },
  { words: ["eval", "review"], access: "read", flags: ["--list"] },
  { words: ["eval", "calibrate"], access: "read" },
  { words: ["eval", "diff"], access: "read" },
  { words: ["eval", "mine-traces"], access: "read" },
  { words: ["eval", "shadow-replay"], access: "read" },
  { words: ["create"], access: "write", flags: ["--yes"] },
  { words: ["generate"], access: "write" },
  { words: ["eval", "seed"], access: "write" },
  { words: ["eval", "seed-judge"], access: "write" },
  { words: ["eval", "migrate-cases"], access: "write" },
  { words: ["eval", "run"], access: "write" },
  { words: ["eval", "matrix"], access: "write" },
  { words: ["eval", "score-traces"], access: "write" },
  { words: ["executions", "export"], access: "write" },
];

/** The leading words of an argv: up to the first flag. */
function leadingWords(argv: readonly string[]): readonly string[] {
  const words: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith("-")) break;
    words.push(arg);
  }
  return words;
}

const startsWith = (words: readonly string[], prefix: readonly string[]): boolean =>
  prefix.every((word, i) => words[i] === word);

/**
 * Which kind of command an argv is, or a refusal. The check is on the leading words, so a flag
 * cannot hide a banned command, and anything that is not on the list is refused (fail closed).
 */
export function classifyCommand(argv: readonly string[]): CliAccess {
  const words = leadingWords(argv);
  if (words.length === 0) throw new ForbiddenCliCommandError(argv.join(" "));
  if (BANNED.some((banned) => startsWith(words, banned))) {
    throw new ForbiddenCliCommandError(words.join(" "));
  }
  // a banned word anywhere before the first flag is refused too: `eval --x approve` is no way round
  const hidden = argv.some((arg) =>
    BANNED.some((banned) => banned.length === 1 && arg === banned[0]),
  );
  if (hidden) throw new ForbiddenCliCommandError(argv.join(" "));
  const found = ALLOWED.find(
    (entry) =>
      startsWith(words, entry.words) && (entry.flags ?? []).every((flag) => argv.includes(flag)),
  );
  if (found === undefined) throw new ForbiddenCliCommandError(argv.join(" "));
  return found.access;
}
