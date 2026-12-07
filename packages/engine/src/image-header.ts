const MAX_HEADER_BYTES = 64 * 1024;
const MAX_IMAGE_SIDE = 8_000;

type Dimensions = readonly [width: number, height: number];

function jpegDimensions(bytes: Buffer): Dimensions | undefined {
  if (bytes.length < 2 || bytes.readUInt16BE() !== 0xffd8) return;
  let offset = 2;
  while (offset + 1 < bytes.length && bytes[offset++] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0 || marker === 0xda || marker === 0xd9) return;
    if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) return;
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
}

function webpDimensions(bytes: Buffer): Dimensions | undefined {
  if (bytes.length < 20 || bytes.toString("latin1", 0, 4) !== "RIFF") return;
  if (bytes.toString("latin1", 8, 12) !== "WEBP") return;
  const size = bytes.readUInt32LE(16);
  if (bytes.readUInt32LE(4) < 12 + size + (size % 2)) return;
  switch (bytes.toString("latin1", 12, 16)) {
    case "VP8X":
      if (size !== 10 || bytes.length < 30) return;
      return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
    case "VP8L":
      if (size < 5 || bytes.length < 25 || bytes[20] !== 0x2f) return;
      return [
        1 + (bytes.readUInt16LE(21) & 0x3fff),
        1 + ((bytes.readUIntLE(22, 3) >>> 6) & 0x3fff),
      ];
    case "VP8 ":
      if (
        size < 10 ||
        bytes.length < 30 ||
        ((bytes[20] ?? 1) & 1) !== 0 ||
        bytes.readUIntBE(23, 3) !== 0x9d012a
      )
        return;
      return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  }
}

const imageReaders: ReadonlyMap<string, (bytes: Buffer) => Dimensions | undefined> = new Map([
  [
    "image/png",
    (bytes: Buffer): Dimensions | undefined => {
      if (bytes.length < 33 || bytes.readBigUInt64BE() !== 0x89504e470d0a1a0an) return;
      if (bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return;
      return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    },
  ],
  ["image/jpeg", jpegDimensions],
  [
    "image/gif",
    (bytes: Buffer): Dimensions | undefined => {
      if (bytes.length < 13 || !["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6)))
        return;
      return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
    },
  ],
  ["image/webp", webpDimensions],
]);

export function imageHeaderIssue(mime: string, base64: string): string | undefined {
  const read = imageReaders.get(mime);
  if (read === undefined) return `unsupported image format (${mime})`;
  const bytes = Buffer.from(base64.slice(0, Math.ceil(MAX_HEADER_BYTES / 3) * 4), "base64");
  const dimensions = read(bytes.subarray(0, MAX_HEADER_BYTES));
  if (dimensions === undefined || dimensions.some((side) => side === 0)) {
    return `invalid or unreadable ${mime} header`;
  }
  if (dimensions.some((side) => side > MAX_IMAGE_SIDE)) {
    return `${dimensions.join(" × ")} pixels exceeds the ${MAX_IMAGE_SIDE}px per-side limit`;
  }
}
