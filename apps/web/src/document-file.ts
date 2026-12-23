import { useCallback, useState } from "react";
import { useQuery, workspaceFetch } from "./api.ts";
import {
  type DocumentProblem,
  type PreviewKind,
  previewLimit,
  responseProblem,
  textKinds,
} from "./document-problem.ts";
import { decodeText, looksBinary, type TextEncoding } from "./document-text.ts";

export type LoadedFile = {
  readonly problem?: DocumentProblem;
  readonly content?: string;
  readonly bytes?: ArrayBuffer;
  readonly encoding?: TextEncoding;
  readonly mtimeMs?: number;
  readonly size?: number;
};

export async function readFile(
  response: Response,
  kind: PreviewKind,
  encoding?: TextEncoding,
): Promise<LoadedFile> {
  const problem = responseProblem(response, previewLimit(kind));
  const mtime = response.headers.get("X-File-Mtime");
  const facts = {
    ...(response.ok && { size: Number(response.headers.get("Content-Length")) }),
    ...(mtime !== null && { mtimeMs: Number(mtime) }),
  };
  const parsed = kind === "word" || kind === "spreadsheet";
  if (problem || !(parsed || textKinds.has(kind))) {
    await response.body?.cancel();
    return problem ? { ...facts, problem } : facts;
  }
  const bytes = await response.arrayBuffer();
  if (parsed) return { ...facts, bytes };
  const text = new Uint8Array(bytes);
  const unknown = kind === "unknown";
  const decoded = unknown && looksBinary(text) ? undefined : decodeText(text, encoding);
  if (!decoded) return { ...facts, problem: unknown ? "unsupported" : "encoding" };
  return {
    ...facts,
    content: decoded.text,
    ...(decoded.encoding && { encoding: decoded.encoding }),
  };
}

export function useDocumentFile(
  url: string,
  kind: PreviewKind,
  revision: number,
  enabled: boolean,
) {
  const [encoding, chooseEncoding] = useState<TextEncoding>();
  const hiddenText = !enabled && textKinds.has(kind);
  const load = useCallback(
    async (signal: AbortSignal) => {
      // A new loader makes useQuery drop its data, so text hidden by a diff never returns outdated.
      void hiddenText;
      return readFile(await workspaceFetch(url, { signal, cache: "no-cache" }), kind, encoding);
    },
    [url, kind, encoding, hiddenText],
  );
  const { data, error } = useQuery(load, revision, enabled);
  return { loaded: data, failed: error !== undefined, chooseEncoding };
}
