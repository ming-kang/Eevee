const urls: Record<string, string> = import.meta.glob(
  [
    "../../../node_modules/pdfjs-dist/cmaps/*.bcmap",
    "../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
    "../../../node_modules/pdfjs-dist/wasm/{jbig2,openjpeg,qcms_bg}.wasm",
  ],
  { eager: true, query: "?url", import: "default" },
);
const byName = new Map(
  Object.entries(urls).map(([path, url]) => [path.slice(path.lastIndexOf("/") + 1), url]),
);

export class PdfData {
  async fetch({ filename }: { readonly filename: string }) {
    const url = byName.get(filename);
    const response = url === undefined ? undefined : await fetch(url);
    if (!response?.ok) throw new Error(`Missing PDF data: ${filename}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}
