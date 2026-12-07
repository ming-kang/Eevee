import type { DirectoryEntry } from "@eevee/protocol";

export function directoryBreadcrumbs(path: string): DirectoryEntry[] {
  const drive = /^[a-z]:[/\\]?/i.exec(path)?.[0];
  const share = /^(?:\\\\|\/\/)[^/\\]+[/\\][^/\\]+[/\\]?/.exec(path)?.[0];
  const windows = drive !== undefined || share !== undefined;
  const separator = windows && path.includes("\\") ? "\\" : "/";
  const prefix = drive ?? share ?? (path.startsWith("/") ? "/" : "");
  const root = drive && drive.length === 2 ? drive + separator : prefix;
  const parts = path
    .slice(prefix.length)
    .split(windows ? /[/\\]+/ : /\/+/)
    .filter(Boolean);
  let current = root;
  return [
    ...(root ? [{ name: root, path: root }] : []),
    ...parts.map((name) => {
      current += (current && !current.endsWith(separator) ? separator : "") + name;
      return { name, path: current };
    }),
  ];
}

export function filterDirectories(
  entries: readonly DirectoryEntry[],
  query: string,
): DirectoryEntry[] {
  const needle = query.trim().toLowerCase();
  return entries.filter(({ name }) => name.toLowerCase().includes(needle));
}
