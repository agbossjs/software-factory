const SPECIAL = /[.+^${}()|[\]\\]/gu;

/** The regular expression of a glob: `*` and `?` stay inside a segment, `**` crosses segments (a double star before a slash may match no directory). */
export function globToRegExp(glob: string, caseInsensitive: boolean): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob.charAt(i);
    if (char === "*" && glob.charAt(i + 1) === "*") {
      const slashAfter = glob.charAt(i + 2) === "/";
      source += slashAfter ? "(?:.*/)?" : ".*";
      i += slashAfter ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(SPECIAL, "\\$&");
  }
  return new RegExp(`^${source}$`, caseInsensitive ? "iu" : "u");
}

/** Whether a `/`-separated relative path matches a glob. */
export function matchesGlob(path: string, glob: string, caseInsensitive = false): boolean {
  return globToRegExp(glob, caseInsensitive).test(path);
}

/** Whether a path matches any of the globs. */
export function matchesAny(
  path: string,
  globs: readonly string[],
  caseInsensitive = false,
): boolean {
  return globs.some((glob) => matchesGlob(path, glob, caseInsensitive));
}
