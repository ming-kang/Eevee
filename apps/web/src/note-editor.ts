import {
  type EditNoteRequest,
  type EditNoteResponse,
  type Note,
  NoteId,
  type NoteOutline,
} from "@eevee/protocol";
import { type nextLine, noteSubtreeRows, noteTextConflict } from "./note-tree.ts";

export type NodeKey = NoteId | `draft-${number}`;
export type EditableNode = Omit<Note, "id" | "in"> & {
  id: NodeKey;
  parentId?: NodeKey;
  folded?: boolean;
};
export type Change = Omit<EditNoteRequest, "id" | "expectedRevision" | "after"> & {
  parentId?: NodeKey | null;
  after?: NodeKey | null;
  folded?: boolean;
};
type NoteStore = {
  read: () => Promise<NoteOutline>;
  write: (input: EditNoteRequest) => Promise<EditNoteResponse>;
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
    if (change.parentId !== undefined) node.parentId = change.parentId ?? undefined;
    if (index < 0 || change.parentId !== undefined || change.after !== undefined) {
      if (index >= 0) nodes.splice(index, 1);
      place(nodes, node, change.after);
    } else nodes[index] = node;
  }
  return nodes;
}

function changed(previous: EditableNode, remote: EditableNode) {
  return (
    previous.id !== remote.id ||
    previous.parentId !== remote.parentId ||
    previous.text !== remote.text ||
    previous.todo !== remote.todo
  );
}

function changedDescendants(saved: EditableNode[], nodes: EditableNode[], key: NodeKey) {
  const before = noteSubtreeRows(saved, key);
  const after = noteSubtreeRows(nodes, key);
  return (
    before.length !== after.length ||
    after.some(({ node }, index) => {
      const original = before[index];
      return !original || changed(original.node, node);
    })
  );
}

export type NoteEditor = ReturnType<typeof createNoteEditor>;
export type Notebook = ReturnType<typeof createNotebook>;

export function createNotebook(store: (root: string | null) => NoteStore) {
  const drafts = new Map<string | null, NoteEditor>();
  return {
    unsaved: () => drafts.size > 0,
    open(root: string | null) {
      const draft = drafts.get(root);
      if (draft) return draft;
      const editor = createNoteEditor({ root, revision: -1, notes: [] }, store(root));
      editor.subscribe(() => {
        if (editor.getSnapshot().dirty) drafts.set(root, editor);
        else if (drafts.get(root) === editor) drafts.delete(root);
      });
      return editor;
    },
  };
}

export function createNoteEditor(initial: NoteOutline, store: NoteStore) {
  const listeners = new Set<() => void>();
  const changes = new Map<NodeKey, Change>();
  const splits = new Map<NodeKey, { source: NodeKey; original: Change }>();
  const conflicts = new Set<NodeKey>();
  const keys = new Map<NoteId, NodeKey>();
  const ids = new Map<NodeKey, NoteId>();
  const keyOf = (id: NoteId) => keys.get(id) ?? id;
  const idOf = (key: NodeKey) => ids.get(key) ?? NoteId.parse(key);
  let next = 0;
  let revision = initial.revision;
  const folded = new Set<NodeKey>();
  function project(outline: NoteOutline): EditableNode[] {
    return outline.notes.map(({ id, in: container, ...fields }) => ({
      ...fields,
      id: keyOf(id),
      parentId: container === outline.root ? undefined : keyOf(NoteId.parse(container)),
    }));
  }
  let saved = project(initial);
  let refresh: number | undefined;
  let originals = new Map(saved.map((node) => [node.id, node]));
  let incoming: NoteOutline | undefined;
  let writing: NodeKey | undefined;
  let error: unknown;
  let pending: Promise<void> | undefined;
  let requested = false;

  function snapshot() {
    const dirty = Array.from(changes).some(
      ([key, patch]) => originals.has(key) || !!patch.text?.trim() || key === writing,
    );
    return {
      nodes: withChanges(saved, changes).map((node) =>
        folded.has(node.id) ? { ...node, folded: true } : node,
      ),
      nextId: `draft-${next}` as const,
      revision,
      saving: writing !== undefined,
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
    const { folded: fold, ...fields } = patch;
    if (fold) folded.add(key);
    else if (fold === false) folded.delete(key);
    if (fields.parentId) folded.delete(fields.parentId);
    if (Object.keys(fields).length) {
      const merged = { ...changes.get(key), ...fields };
      if (fields.in !== undefined) {
        delete merged.parentId;
        if (fields.after === undefined) delete merged.after;
      } else if (fields.parentId !== undefined) delete merged.in;
      changes.set(key, merged);
    }
    publish();
  }
  function split(node: EditableNode, line: NonNullable<ReturnType<typeof nextLine>>) {
    const key = current.nextId;
    const source = node.id;
    const changed = node.text !== line.before;
    if (changed) change(source, { text: line.before });
    change(key, line.insert);
    const original = changes.get(key);
    if (changed && original) splits.set(key, { source, original });
  }
  function discard(key: NodeKey) {
    splits.delete(key);
    for (const [child, split] of splits) {
      if (split.source !== key) continue;
      splits.delete(child);
      if (changes.get(child) === split.original) discard(child);
      else conflicts.add(child);
    }
    changes.delete(key);
    conflicts.delete(key);
    if (!changes.size) error = undefined;
    publish();
  }
  function adopt(page: NoteOutline) {
    if (
      page.root !== initial.root ||
      page.revision <= revision ||
      (refresh !== undefined && page.revision < refresh)
    )
      return;
    refresh = undefined;
    const nodes = project(page);
    const incomingNodes = new Map(nodes.map((node) => [node.id, node]));
    for (const [key, patch] of changes) {
      if (patch.parentId && originals.has(patch.parentId) && !incomingNodes.has(patch.parentId)) {
        delete patch.parentId;
        delete patch.after;
        conflicts.add(key);
      }
      if (patch.after && originals.has(patch.after) && !incomingNodes.has(patch.after)) {
        delete patch.after;
      }
      const previous = originals.get(key);
      if (!previous) continue;
      const remote = incomingNodes.get(key);
      if (!remote) {
        if (!patch.remove && patch.text?.trim()) {
          changes.set(key, { text: patch.text, todo: previous.todo });
          conflicts.add(key);
        } else {
          changes.delete(key);
          conflicts.delete(key);
        }
        continue;
      }
      if (patch.remove) {
        if (changed(previous, remote) || (patch.recursive && changedDescendants(saved, nodes, key)))
          conflicts.add(key);
        continue;
      }
      if (patch.text !== undefined) {
        const outcome = noteTextConflict(previous.text, patch.text, remote.text);
        if (outcome === "conflict") conflicts.add(key);
        if (outcome === "adopt") {
          delete patch.text;
        }
      }
      if (patch.todo !== undefined) {
        if ((patch.todo ?? undefined) === remote.todo) delete patch.todo;
        else if (previous.todo !== remote.todo) conflicts.add(key);
      }
      const moving =
        patch.in !== undefined || patch.parentId !== undefined || patch.after !== undefined;
      if (
        moving &&
        (previous.parentId !== remote.parentId || changedDescendants(saved, nodes, key))
      )
        conflicts.add(key);
      if (!Object.keys(patch).length) {
        changes.delete(key);
        conflicts.delete(key);
      }
    }
    saved = nodes;
    originals = incomingNodes;
    revision = page.revision;
  }
  function receive(page: NoteOutline) {
    if (page.root !== initial.root || page.revision <= revision) return;
    if (writing) {
      if (!incoming || page.revision > incoming.revision) incoming = page;
    } else {
      adopt(page);
      publish();
    }
  }
  async function reread() {
    const page =
      refresh !== undefined && incoming && incoming.revision >= refresh
        ? incoming
        : await store.read();
    adopt(incoming && incoming.revision > page.revision ? incoming : page);
    if (refresh !== undefined) throw new Error("Note outline is out of date");
  }
  async function commit(key: NodeKey) {
    const split = splits.get(key);
    if (split && changes.has(split.source)) return;
    splits.delete(key);
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = revision;
      try {
        await write(key);
        return;
      } catch (cause) {
        if (
          refresh !== undefined ||
          !(cause instanceof Error && "status" in cause && cause.status === 409)
        )
          throw cause;
        await reread();
        if (conflicts.has(key) || !changes.has(key)) return;
        if (attempt || revision <= before) throw cause;
      }
    }
  }
  async function write(key: NodeKey) {
    const patch = changes.get(key);
    if (!patch || conflicts.has(key)) return;
    const existing = originals.get(key);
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
    const { parentId, after, ...fields } = patch;
    const request: EditNoteRequest = patch.remove
      ? { remove: true, ...(patch.recursive && { recursive: true }) }
      : { ...fields };
    if (existing) request.id = idOf(key);
    if (!patch.remove) {
      if (fields.in === undefined && (parentId !== undefined || !existing))
        request.in = parentId ? idOf(parentId) : initial.root;
      if (after !== undefined) request.after = after === null ? null : idOf(after);
    }
    const expectedRevision = revision;
    writing = key;
    publish();
    try {
      const result = await store.write({ ...request, expectedRevision });
      if (!existing) {
        keys.set(result.id, key);
        ids.set(key, result.id);
      }
      if (result.revision > revision) refresh = result.revision;
      saved = withChanges(saved, new Map([[key, patch]]));
      originals = new Map(saved.map((node) => [node.id, node]));
      const latest = changes.get(key);
      if (latest) {
        for (const field of Object.keys(patch) as (keyof Change)[]) {
          if (latest[field] === patch[field]) delete latest[field];
        }
        if (!Object.keys(latest).length) changes.delete(key);
      }
      await reread();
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
      if (refresh !== undefined || revision < 0) await reread();
      while (requested) {
        requested = false;
        for (const key of [...changes.keys()]) await commit(key);
      }
    } catch (cause) {
      error = cause;
    } finally {
      publish();
    }
  }
  function flush() {
    if (!changes.size && !pending && refresh === undefined) return Promise.resolve();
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
    split,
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
