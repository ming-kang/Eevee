import type { Cursor } from "@earendil-works/pi-durable";
import { EngineError } from "./engine-error.ts";

export function encodeCursor(cursor: Cursor, scope: string): string {
  return Buffer.from(JSON.stringify({ ...cursor, scope }), "utf8").toString("base64url");
}

export function decodeCursor(raw: string, expectedScope: string): Cursor {
  if (raw.length === 0 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new EngineError("invalid_request", "Invalid pagination cursor");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new EngineError("invalid_request", "Invalid pagination cursor");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new EngineError("invalid_request", "Invalid pagination cursor");
  }
  const fields = parsed as { after?: unknown; order?: unknown; scope?: unknown };
  if (fields.scope !== expectedScope) {
    throw new EngineError("invalid_request", "Pagination cursor belongs to another conversation");
  }
  return {
    after: fields.after as Cursor["after"],
    ...(fields.order === undefined ? {} : { order: fields.order as Cursor["order"] }),
  };
}
