const GUIDE_PATH = /^eevee:guides?(?:\/([^?#]*))?(?:[?#].*)?$/i;

/** The guide a `read` path names, such as `genui/charts`; undefined when it names something else. */
export function guidePath(path: string): string | undefined {
  const match = GUIDE_PATH.exec(path.trim());
  return match ? (match[1] ?? "").replace(/\/+$/, "").toLowerCase() : undefined;
}
