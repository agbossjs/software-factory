import { parse } from "yaml";
import { InvalidProfileError } from "../errors/factory-errors.js";
import type { FactoryProfile } from "./factory-config.js";
import { validateProfile } from "./validate-profile.js";

/** A profile name is a file name: lower-case words, never a path. */
export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** Parses the text of `<name>.profile.yaml` and checks it; the file's `name` must be the name it was asked for. */
export function profileFromYaml(name: string, text: string): FactoryProfile {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new InvalidProfileError([
      `profile "${name}" is not valid YAML: ${error instanceof Error ? error.message : "?"}`,
    ]);
  }
  const profile = validateProfile(raw);
  if (profile.name !== name) {
    throw new InvalidProfileError([
      `the file of profile "${name}" says its name is "${profile.name}"`,
    ]);
  }
  return profile;
}
