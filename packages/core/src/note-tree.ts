import { isNoteDate, type NoteContainer, NoteId } from "@eevee/protocol";
import type { NotesIndexState } from "./docs.ts";
import { ProjectError } from "./errors.ts";

export type Placement = { id: NoteId; in: NoteContainer };
type Tree = NotesIndexState["children"];

export function checkRoot(root: NoteContainer) {
  if (root !== null && !isNoteDate(root))
    throw new ProjectError("invalid_message", "Use a calendar date (YYYY-MM-DD) or the root.");
}

export function dates(tree: Tree) {
  return Object.keys(tree).filter(isNoteDate).sort().reverse();
}

export function* placements(tree: Tree, skip = 0) {
  for (const [key, ids] of Object.entries(tree)) {
    for (const id of ids) {
      if (skip > 0) skip--;
      else yield { id, in: key === "root" ? null : key };
    }
  }
}

export function parents(tree: Tree) {
  const result = new Map<NoteId, NoteContainer>();
  for (const row of placements(tree)) result.set(row.id, row.in);
  return result;
}

export function parentOf(index: ReadonlyMap<NoteId, NoteContainer>, id: NoteId) {
  const parent = index.get(id);
  if (parent === undefined) throw new ProjectError("note_not_found", `Unknown note ${id}.`);
  return parent;
}

export function rootOf(
  index: ReadonlyMap<NoteId, NoteContainer>,
  container: NoteContainer,
  moving?: NoteId,
) {
  while (NoteId.is(container)) {
    if (container === moving)
      throw new ProjectError("invalid_message", "A note cannot move under itself.");
    container = parentOf(index, container);
  }
  checkRoot(container);
  return container;
}

export function* walk(
  tree: Tree,
  container: NoteContainer | undefined,
  depth = Infinity,
): Generator<Placement & { depth: number }> {
  if (container === undefined) {
    yield* walk(tree, null, depth);
    for (const date of dates(tree)) yield* walk(tree, date, depth);
    return;
  }
  const stack = [{ container, at: 0 }];
  while (stack.length) {
    const frame = stack.at(-1);
    if (!frame) break;
    const id = tree[frame.container ?? "root"]?.[frame.at++];
    if (!id) {
      stack.pop();
      continue;
    }
    yield { id, in: frame.container, depth: stack.length - 1 };
    if (stack.length <= depth && tree[id]) stack.push({ container: id, at: 0 });
  }
}

function detach(tree: Tree, note: Placement, promote: NoteId[] = []) {
  const key = note.in ?? "root";
  const siblings = tree[key];
  if (!siblings) throw new ProjectError("note_not_found", `Unknown note ${note.id}.`);
  const at = siblings.indexOf(note.id);
  siblings.splice(at, 1, ...promote);
  if (!siblings.length) delete tree[key];
}

export function place(
  tree: Tree,
  id: NoteId,
  from: NoteContainer | undefined,
  to: NoteContainer,
  after?: NoteId | null,
) {
  if (from === to && after === undefined) return;
  if (from !== undefined) detach(tree, { id, in: from });
  const key = to ?? "root";
  tree[key] ??= [];
  const siblings = tree[key];
  const at =
    after === undefined ? siblings.length : after === null ? 0 : siblings.indexOf(after) + 1;
  if (after && !at)
    throw new ProjectError("invalid_message", `Note ${after} is not a sibling under that parent.`);
  siblings.splice(at, 0, id);
}

export function remove(tree: Tree, note: Placement, recursive: boolean) {
  const ids = [note.id];
  if (recursive) for (const child of walk(tree, note.id)) ids.push(child.id);
  detach(tree, note, recursive ? [] : tree[note.id]);
  for (const id of ids) delete tree[id];
  return ids;
}
