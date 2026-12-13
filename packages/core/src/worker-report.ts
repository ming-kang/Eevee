import { clipText, type TicketTodo } from "@eevee/protocol";

export const MAX_REPORT_CHARS = 4000;
const MAX_EDITED_BYTES = 1024;
const EDITED_PREFIX = "Edited (edit/write): ";
const EDITED_PREFIX_BYTES = Buffer.byteLength(EDITED_PREFIX);

export function formatOpenTodos(todos: readonly TicketTodo[]): string {
  const open = todos.filter((todo) => !todo.done);
  if (open.length === 0) return "";
  const items = open
    .slice(0, 3)
    .map((todo) => `${todo.id} ${clipText(todo.text.replace(/\s+/g, " ").trim(), 100)}`);
  if (open.length > items.length) items.push(`+${open.length - items.length} more`);
  return `Open to-dos (${open.length}/${todos.length}): ${items.join("; ")}`;
}

export function formatEditedPaths(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  const included: string[] = [];
  let includedBytes = EDITED_PREFIX_BYTES;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i] as string;
    const singleLine = path.replace(/[\r\n]/g, (value) => JSON.stringify(value).slice(1, -1));
    const singleLineBytes = Buffer.byteLength(singleLine);
    const sepBytes = included.length > 0 ? 2 : 0;
    const count = paths.length - included.length - 1;
    const suffixBytes = count > 0 ? Buffer.byteLength(` (+${count} more)`) : 0;
    if (includedBytes + sepBytes + singleLineBytes + suffixBytes > MAX_EDITED_BYTES) break;
    included.push(singleLine);
    includedBytes += sepBytes + singleLineBytes;
  }
  const remaining = paths.length - included.length;
  const suffix = remaining === 0 ? "" : `${included.length === 0 ? "" : " "}(+${remaining} more)`;
  return EDITED_PREFIX + included.join(", ") + suffix;
}
