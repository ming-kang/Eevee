export type Revision = { readonly revision: number; readonly updatedAt: number };

export function nextRevision(item: Revision, updatedAt = Date.now()): Revision {
  return { revision: item.revision + 1, updatedAt };
}
