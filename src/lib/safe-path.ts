/**
 * A newline, carriage return or other control character never appears in a real
 * repo file path, but would let the value break out of the single instruction
 * line — or the shell command — the path is placed into (for example, forging an
 * extra numbered step). Paths that carry one are dropped before a generated
 * instruction surfaces them; the kept paths should still be returned inside
 * {@link wrapUntrusted} so any remaining shell metacharacters are read as data.
 */
/** Whether `path` carries a control character (newline, carriage return, …). */
export function hasUnsafePathChars(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Drop every path that carries a control character, keeping order. */
export function dropUnsafePaths(paths: string[]): string[] {
  return paths.filter((path) => !hasUnsafePathChars(path));
}
