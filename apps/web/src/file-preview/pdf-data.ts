const assets: Record<string, string> = import.meta.glob(
  [
    "../../../../node_modules/pdfjs-dist/cmaps/*.bcmap",
    "../../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
    "../../../../node_modules/pdfjs-dist/wasm/{jbig2,openjpeg,qcms_bg}.wasm",
  ],
  { eager: true, query: "?url", import: "default" },
);
const urls = new Map(
  Object.entries(assets).map(([path, url]) => [path.slice(path.lastIndexOf("/") + 1), url]),
);

export class PdfData {
  async fetch({ filename }: { filename: string }) {
    const url = urls.get(filename);
    const response = url ? await fetch(url) : undefined;
    if (!response?.ok) throw new Error(`Missing PDF resource: ${filename}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}
