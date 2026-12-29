export class PreviewLimit extends Error {
  readonly reason: "bytes" | "complex";
  constructor(reason: "bytes" | "complex") {
    super(reason);
    this.reason = reason;
  }
}

export async function boundedBytes(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (Number(response.headers.get("content-length")) <= limit) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes.buffer;
      }
      size += value.byteLength;
      if (size > limit) break;
      chunks.push(value);
    }
  }
  await reader.cancel();
  throw new PreviewLimit("bytes");
}

const maxExpanded = 64 * 1024 ** 2;

export function checkOfficeSize(buffer: ArrayBuffer) {
  const data = new DataView(buffer);
  if (data.byteLength < 4 || data.getUint32(0, true) !== 0x04034b50) return;
  const last = data.byteLength - 22;
  for (let at = last; at >= Math.max(0, last - 65535); at--) {
    if (data.getUint32(at, true) !== 0x06054b50 || at + data.getUint16(at + 20, true) !== last)
      continue;
    const entries = data.getUint16(at + 10, true);
    if (entries > 8192) throw new PreviewLimit("complex");
    let offset = data.getUint32(at + 16, true);
    let total = 0;
    for (let i = 0; i < entries; i++) {
      if (offset + 46 > at || data.getUint32(offset, true) !== 0x02014b50)
        throw new Error("Invalid ZIP directory");
      total += data.getUint32(offset + 24, true);
      if (total > maxExpanded) throw new PreviewLimit("complex");
      offset +=
        46 +
        data.getUint16(offset + 28, true) +
        data.getUint16(offset + 30, true) +
        data.getUint16(offset + 32, true);
    }
    if (offset !== at) throw new Error("Invalid ZIP directory");
    return;
  }
  throw new Error("Missing ZIP directory");
}
