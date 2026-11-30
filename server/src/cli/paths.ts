import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Path checks shared by the commands that write private files (the cutover record, the legacy
 * resource list). Neutral on purpose: it ships in both images.
 */

/** Whether `path` is `root` or inside it; letter case ignored on Windows. */
function isInside(path: string, root: string): boolean {
  const fold = (text: string) => (process.platform === "win32" ? text.toLowerCase() : text);
  const rest = relative(fold(root), fold(path));
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Whether the path, as written and as it really is, lies inside the repository. */
export function insideRepository(path: string, repoRoot: string): boolean {
  const roots = [resolve(repoRoot), realOrSelf(repoRoot)];
  const written = resolve(path);
  const real = existsSync(written)
    ? realOrSelf(written)
    : join(realOrSelf(dirname(written)), basename(written));
  return roots.some((root) => isInside(written, root) || isInside(real, root));
}
