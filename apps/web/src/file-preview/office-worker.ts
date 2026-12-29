import { checkOfficeSize, PreviewLimit } from "./limits.ts";
import type { OfficeJob, OfficeResult } from "./office.ts";

async function convert({ kind, bytes }: OfficeJob): Promise<OfficeResult> {
  checkOfficeSize(bytes);
  if (kind === "excel") {
    const { readExcel } = await import("./excel.ts");
    return { sheets: readExcel(bytes) };
  }
  const { default: mammoth } = await import("mammoth");
  const { value } = await mammoth.convertToHtml(
    { arrayBuffer: bytes },
    {
      externalFileAccess: false,
      includeEmbeddedStyleMap: false,
      idPrefix: "fp-word-",
      styleMap: [
        "p[style-name='Title'] => h1:fresh",
        "p[style-name='Quote'] => blockquote:fresh",
        "p[style-name='Intense Quote'] => blockquote:fresh",
        "u => u",
      ],
    },
  );
  if (value.length > 32 * 1024 ** 2) throw new PreviewLimit("complex");
  return { word: value };
}

self.onmessage = (event: MessageEvent<OfficeJob>) => {
  void convert(event.data).then(
    (result) => self.postMessage(result),
    (error) => self.postMessage({ error: String(error), complex: error instanceof PreviewLimit }),
  );
};
