const windowsDirectory = /^(?:[a-z]:|\\\\)/i;

export function workspacePath(directory: string, path: string) {
  const separator = windowsDirectory.test(directory) ? "\\" : "/";
  const root = directory.endsWith(separator) ? directory : directory + separator;
  return root + path.replaceAll("/", separator);
}
