import { type EditTodayRequest, NodeId, type TodayNode, type TodayPage } from "@eevee/protocol";
import { todayTextConflict } from "./today-tree.ts";

export type NodeKey = NodeId | `draft-${number}`;
export type EditableNode = Omit<TodayNode, "id" | "parentId"> & { id: NodeKey; parentId?: NodeKey };
export type Change = Omit<
  EditTodayRequest,
  "nodeId" | "expectedRevision" | "parentId" | "after"
> & { parentId?: NodeKey | null; after?: NodeKey | null };
type TodayStore = {
  read: () => Promise<TodayPage>;
  write: (input: EditTodayRequest) => Promise<TodayPage>;
};

function place(nodes: EditableNode[], node: EditableNode, after: NodeKey | null | undefined) {
  const index =
    after === null
      ? nodes.findIndex((item) => item.parentId === node.parentId)
      : nodes.findIndex((item) => item.id === after);
  nodes.splice(index < 0 ? nodes.length : index + (after === null ? 0 : 1), 0, node);
}

function withChanges(saved: EditableNode[], changes: Map<NodeKey, Change>) {
  const nodes = [...saved];
  for (const [id, change] of changes) {
    const index = nodes.findIndex((item) => item.id === id);
    const node: EditableNode = { id, text: "", ...nodes[index] };
    if (change.text !== undefined) node.text = change.text;
    if (change.todo !== undefined) node.todo = change.todo ?? undefined;
    if (change.folded !== undefined) node.folded = change.folded;
    if (change.parentId !== undefined) node.parentId = change.parentId ?? undefined;
    if (index < 0 || change.parentId !== undefined || change.after !== undefined) {
      if (index >= 0) nodes.splice(index, 1);
      place(nodes, node, change.after);
    } else nodes[index] = node;
  }
  return nodes;
}

export type TodayEditor = ReturnType<typeof createTodayEditor>;
export type TodayNotebook = ReturnType<typeof createTodayNotebook>;

export function createTodayNotebook(store: (date: string) => TodayStore) {
  const drafts = new Map<string, TodayEditor>();
  return {
    unsaved: () => drafts.size > 0,
    open(date: string) {
      const draft = drafts.get(date);
      if (draft) return draft;
      const editor = createTodayEditor(
        { date, revision: -1, nodes: [], updatedAt: 0 },
        store(date),
      );
      editor.subscribe(() => {
        if (editor.getSnapshot().dirty) drafts.set(date, editor);
        else if (drafts.get(date) === editor) drafts.delete(date);
      });
      return editor;
    },
  };
}

export function createTodayEditor(initial: TodayPage, store: TodayStore) {
  const listeners = new Set<() => void>();
  const changes = new Map<NodeKey, Change>();
  const conflicts = new Set<NodeKey>();
  const keys = new Map<NodeId, NodeKey>();
  const ids = new Map<NodeKey, NodeId>();
  const keyOf = (id: NodeId) => keys.get(id) ?? id;
  const idOf = (key: NodeKey) => ids.get(key) ?? NodeId.parse(key);
  let next = 0;
  let revision = initial.revision;
  let saved: EditableNode[] = initial.nodes;
  let originals = new Map(saved.map((node) => [node.id, node]));
  let incoming: TodayPage | undefined;
  let writing: NodeKey | undefined;
  let error: unknown;
  let pending: Promise<void> | undefined;
  let requested = false;

  function snapshot() {
    const dirty = Array.from(changes).some(
      ([key, patch]) => originals.has(key) || !!patch.text?.trim() || key === writing,
    );
    return {
      nodes: withChanges(saved, changes),
      nextId: `draft-${next}` as const,
      revision,
      dirty,
      error,
    };
  }
  let current = snapshot();
  function publish() {
    current = snapshot();
    for (const listener of listeners) listener();
  }
  function change(key: NodeKey, patch: Change) {
    if (key === current.nextId) next++;
    if (patch.parentId && current.nodes.some((node) => node.id === patch.parentId && node.folded)) {
      changes.set(patch.parentId, { ...changes.get(patch.parentId), folded: false });
    }
    changes.set(key, { ...changes.get(key), ...patch });
    publish();
  }
  function discard(key: NodeKey) {
    changes.delete(key);
    conflicts.delete(key);
    if (!changes.size) error = undefined;
    publish();
  }
  function adopt(page: TodayPage, own?: NodeKey) {
    if (page.revision <= revision) return;
    const nodes = page.nodes.map((node) => ({
      ...node,
      id: keyOf(node.id),
      parentId: node.parentId && keyOf(node.parentId),
    }));
    const incomingNodes = new Map(nodes.map((node) => [node.id, node]));
    for (const [key, patch] of changes) {
      if (own === key) continue;
      if (patch.parentId && originals.has(patch.parentId) && !incomingNodes.has(patch.parentId)) {
        delete patch.parentId;
        delete patch.after;
        if (patch.text?.trim()) conflicts.add(key);
      }
      if (patch.after && originals.has(patch.after) && !incomingNodes.has(patch.after)) {
        delete patch.after;
      }
      const previous = originals.get(key);
      if (!previous) continue;
      const remote = incomingNodes.get(key);
      if (!remote) {
        if (patch.text?.trim()) {
          changes.set(key, { text: patch.text, todo: previous.todo });
          conflicts.add(key);
        } else {
          changes.delete(key);
          conflicts.delete(key);
        }
      } else if (patch.text !== undefined) {
        const outcome = todayTextConflict(previous.text, patch.text, remote.text);
        if (outcome === "conflict") conflicts.add(key);
        if (outcome === "adopt") {
          delete patch.text;
          conflicts.delete(key);
        }
      }
    }
    saved = nodes;
    originals = incomingNodes;
    revision = page.revision;
  }
  function receive(page: TodayPage) {
    if (page.revision <= revision) return;
    if (writing) {
      if (!incoming || page.revision > incoming.revision) incoming = page;
    } else {
      adopt(page);
      publish();
    }
  }
  async function commit(key: NodeKey, patch: Change) {
    const existing = originals.get(key);
    if (conflicts.has(key)) return;
    if (!existing && patch.remove) {
      changes.delete(key);
      return;
    }
    if (!patch.remove && !(patch.text ?? existing?.text)?.trim()) return;
    if (existing && patch.text === existing.text) delete patch.text;
    if (!Object.keys(patch).length) {
      changes.delete(key);
      return;
    }
    writing = key;
    try {
      const { parentId, after, ...fields } = patch;
      const page = await store.write({
        ...fields,
        ...(existing ? { nodeId: idOf(key) } : { singleNode: patch.singleNode ?? true }),
        ...(parentId !== undefined && { parentId: parentId === null ? null : idOf(parentId) }),
        ...(after !== undefined && { after: after === null ? null : idOf(after) }),
        expectedRevision: revision,
      });
      if (!existing) {
        const created = page.nodes.find((item) => !originals.has(keyOf(item.id)));
        if (created) {
          keys.set(created.id, key);
          ids.set(key, created.id);
        }
      }
      if (changes.get(key) === patch) changes.delete(key);
      adopt(page.date === initial.date ? page : await store.read(), key);
    } finally {
      writing = undefined;
      if (incoming) {
        adopt(incoming);
        incoming = undefined;
      }
      publish();
    }
  }
  async function drain() {
    error = undefined;
    try {
      while (requested) {
        requested = false;
        for (const key of [...changes.keys()]) {
          const patch = changes.get(key);
          if (patch) await commit(key, patch);
        }
      }
    } catch (cause) {
      error = cause;
      if (cause instanceof Error && "status" in cause && cause.status === 409) {
        try {
          adopt(await store.read());
          if (conflicts.size) error = undefined;
        } catch (failure) {
          error = failure;
        }
      }
    } finally {
      publish();
    }
  }
  function flush() {
    if (!changes.size && !pending) return Promise.resolve();
    requested = true;
    pending ??= Promise.resolve()
      .then(drain)
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => current,
    receive,
    change,
    discard,
    flush,
    idOf,
    keyOf,
    isSaved: (key: NodeKey) => originals.has(key),
    remove(key: NodeKey) {
      if (!originals.has(key) && writing !== key) discard(key);
      else {
        change(key, { remove: true });
        void flush();
      }
    },
    hasConflict: (key: NodeKey) => conflicts.has(key),
    keep(key: NodeKey) {
      conflicts.delete(key);
      return flush();
    },
    finish(key: NodeKey) {
      const patch = changes.get(key);
      if (
        patch &&
        !patch.remove &&
        !patch.text?.trim() &&
        !conflicts.has(key) &&
        writing !== key &&
        (patch.text !== undefined || !originals.has(key))
      )
        discard(key);
      return flush();
    },
  };
}
