import { requestRaw } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { decode } from "../surfaces/files/text.ts";
import { Spinner } from "../ui/index.ts";
import { DataTable, TextTable } from "./DataTable.tsx";
import type { Fallback } from "./FilePreview.tsx";
import { byteLimit } from "./formats.ts";
import { boundedBytes } from "./limits.ts";
import { readOffice } from "./office.ts";
import { WordDocument } from "./WordDocument.tsx";

export default function DocumentView({
  kind,
  url,
  name,
  fallback,
}: {
  kind: "csv" | "tsv" | "excel" | "word";
  url: string;
  name: string;
  fallback: Fallback;
}) {
  const { data, error } = useQuery(`${url}:${kind}`, true, async (signal) => {
    const response = await requestRaw(url, { signal, cache: "no-store" });
    const bytes = await boundedBytes(response, byteLimit(kind));
    signal.throwIfAborted();
    if (kind === "word" || kind === "excel") return readOffice({ kind, bytes }, signal);
    const text = decode(new Uint8Array(bytes));
    if (!text) throw new Error("Invalid text encoding");
    return text;
  });
  if (error !== undefined) return fallback(error);
  if (!data)
    return (
      <div className="fp-loading">
        <Spinner />
      </div>
    );
  if ("text" in data)
    return (
      <TextTable url={url} name={name} text={data.text} separator={kind === "csv" ? "," : "\t"} />
    );
  return "word" in data ? (
    <WordDocument url={url} content={data.word} />
  ) : (
    <DataTable url={url} sheets={data.sheets} />
  );
}
