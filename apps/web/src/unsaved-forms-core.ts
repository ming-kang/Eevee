export type FormLeave = { readonly proceed: () => void };

export function createUnsavedForms() {
  const dirty = new Set<string>();
  const listeners = new Set<() => void>();
  let pending: FormLeave | undefined;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    dirty: () => dirty.size > 0,
    pending: () => pending,
    mark(id: string, unsaved: boolean) {
      if (dirty.has(id) === unsaved) return;
      if (unsaved) dirty.add(id);
      else dirty.delete(id);
      if (!dirty.size) pending = undefined;
      notify();
    },
    leave(proceed: () => void) {
      if (pending) return;
      if (!dirty.size) {
        proceed();
        return;
      }
      pending = { proceed };
      notify();
    },
    settle(discard: boolean) {
      const leaving = pending;
      pending = undefined;
      notify();
      if (discard) leaving?.proceed();
    },
  };
}
