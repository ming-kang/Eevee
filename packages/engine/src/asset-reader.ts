import { constants } from "node:fs";
import { copyFile, mkdtempDisposable, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { VerifiedInputAsset } from "@eevee/core";
import {
  IMAGE_HEADER_BYTES,
  imagePreviewPixels,
  MAX_IMAGE_PREVIEW_BYTES,
} from "./attachment-preview.ts";
import { sniffImageMime } from "./conversation-blobs.ts";
import { resolveAssetFile } from "./project-assets.ts";

async function directlyReadable(path: string, size: number) {
  await using handle = await open(path, "r");
  const { buffer, bytesRead } = await handle.read({
    buffer: Buffer.alloc(Math.min(size, IMAGE_HEADER_BYTES)),
  });
  const header = buffer.subarray(0, bytesRead);
  const bmp = header.length >= 14 && header.toString("latin1", 0, 2) === "BM" && header.includes(0);
  if (sniffImageMime(header).startsWith("image/") || bmp)
    return size <= MAX_IMAGE_PREVIEW_BYTES && imagePreviewPixels(header) !== undefined;
  if (header.includes(0) || header.toString("ascii", 0, 5) === "%PDF-") return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(header, { stream: size > bytesRead });
    return true;
  } catch {
    return false;
  }
}

export function createAssetReader(projectDir: string) {
  const copies = new AsyncDisposableStack();
  return {
    async open(asset: VerifiedInputAsset) {
      const source = await resolveAssetFile(projectDir, asset);
      if (await directlyReadable(source, asset.size)) return { path: source, workingCopy: false };
      const directory = copies.use(await mkdtempDisposable(join(tmpdir(), "eevee-asset-")));
      const extension = extname(asset.name);
      const path = join(
        directory.path,
        `input${/^\.[a-z0-9]{1,16}$/i.test(extension) ? extension : ""}`,
      );
      await copyFile(source, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      return { path, workingCopy: true };
    },
    close: () => copies.disposeAsync(),
  };
}
