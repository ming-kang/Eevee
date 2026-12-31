export function guidePath(ref: string): string | undefined {
  return /^eevee:guide\/([a-z0-9-]+(?:\/[a-z0-9-]+)*)$/.exec(ref)?.[1];
}
