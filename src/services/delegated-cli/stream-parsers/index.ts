import { DelegatedCliKind } from "../../../config/factory-config.js";
import { agyParser } from "./agy.js";
import { claudeParser } from "./claude.js";
import { codexParser } from "./codex.js";
import type { StreamParser } from "./types.js";

/** A fresh parser for one session of `cli`. */
export function parserFor(cli: DelegatedCliKind): StreamParser {
  switch (cli) {
    case DelegatedCliKind.Claude:
      return claudeParser();
    case DelegatedCliKind.Codex:
      return codexParser();
    case DelegatedCliKind.Agy:
      return agyParser();
  }
}
