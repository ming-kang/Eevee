const MAX_EDITED_BYTES = 1024;
const EDITED_PREFIX = "Edited (edit/write): ";

export function formatEditedPaths(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  const included: string[] = [];
  for (const path of paths) {
    const singleLine = path.replace(/[\r\n]/g, (value) => JSON.stringify(value).slice(1, -1));
    const count = paths.length - included.length - 1;
    const suffix = count > 0 ? ` (+${count} more)` : "";
    if (
      Buffer.byteLength(EDITED_PREFIX + [...included, singleLine].join(", ") + suffix) >
      MAX_EDITED_BYTES
    )
      break;
    included.push(singleLine);
  }
  const remaining = paths.length - included.length;
  const suffix = remaining === 0 ? "" : `${included.length === 0 ? "" : " "}(+${remaining} more)`;
  return EDITED_PREFIX + included.join(", ") + suffix;
}
