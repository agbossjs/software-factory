import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AllowAmbientEffects, Injectable, type InferEnv } from "@agboss/core";
import { PROFILE_NAME, profileFromYaml } from "../../config/profile-file.js";
import type { FactoryProfile } from "../../config/factory-config.js";
import { factoryEnv } from "../../environments/factory.env.js";
import { InvalidProfileError } from "../../errors/factory-errors.js";

/**
 * The factory profile of this run (`profiles/<FACTORY_PROFILE>.profile.yaml`), read and checked
 * on every call: the file is the source, nothing is remembered between calls.
 */
@Injectable({ deps: [factoryEnv], effect: "reads" })
@AllowAmbientEffects({ reason: "reads the profile file from disk" })
export class FactoryProfileService {
  constructor(private readonly settings: InferEnv<typeof factoryEnv>) {}

  async current(): Promise<FactoryProfile> {
    const name = this.settings.profile;
    if (!PROFILE_NAME.test(name))
      throw new InvalidProfileError([`"${name}" is not a profile name`]);
    let text: string;
    try {
      text = await readFile(join(this.settings.profilesDir, `${name}.profile.yaml`), "utf8");
    } catch {
      throw new InvalidProfileError([
        `profile "${name}" has no file in ${this.settings.profilesDir}`,
      ]);
    }
    return profileFromYaml(name, text);
  }
}
