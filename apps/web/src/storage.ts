export function readStorage(key: string, storage?: Pick<Storage, "getItem">): string | null {
  try {
    return (storage ?? window.localStorage).getItem(key);
  } catch {
    return null;
  }
}

export function readStorageJson(key: string, storage?: Pick<Storage, "getItem">): unknown {
  try {
    const raw = readStorage(key, storage);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function writeStorage(
  key: string,
  value: string,
  storage?: Pick<Storage, "setItem">,
): boolean {
  try {
    (storage ?? window.localStorage).setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeStorage(key: string, storage?: Pick<Storage, "removeItem">): boolean {
  try {
    (storage ?? window.localStorage).removeItem(key);
    return true;
  } catch {
    return false;
  }
}
