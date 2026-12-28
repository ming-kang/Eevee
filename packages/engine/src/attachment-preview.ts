import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import type { BinaryReader } from "@earendil-works/pi-durable/env";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { type ImageProcessor, imageLimits } from "@earendil-works/pi-durable/tools";
import { imageSize } from "image-size";

export const IMAGE_HEADER_BYTES = 64 * 1024;
export const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 32 * 1024;

export function imagePreviewPixels(header: Uint8Array): number | undefined {
  try {
    const { type, width, height } = imageSize(header.subarray(0, IMAGE_HEADER_BYTES));
    if (!type || !["png", "jpg", "gif", "webp", "bmp"].includes(type)) return;
    const pixels = width * height;
    if (width > 0 && height > 0 && pixels <= 16_000_000) return pixels;
  } catch {
    return;
  }
}

let pending: Promise<ImageProcessor> | undefined;
const defaultImageProcessor: ImageProcessor = {
  prepare: async (bytes, mimeType, limits) => {
    pending ??= createNodePiImages();
    return (await pending).prepare(bytes, mimeType, limits);
  },
};

type Preview = { note: string; part?: ImageContent | TextContent };
const unavailable = { note: "Preview unavailable: file read failed." };

export function createAttachmentPreviewer(model?: Model<Api>, processor = defaultImageProcessor) {
  const context = model?.contextWindow ?? 128_000;
  const requestLimit = model?.inputLimits?.maxRequestBytes ?? Infinity;
  const images = model?.inputLimits?.images;
  let textBytes = Math.min(64 * 1024, Math.floor(context / 2), Math.floor(requestLimit / 4));
  let imageBytes = 12 * 1024 * 1024;
  let encodedBytes = Math.min(12 * 1024 * 1024, Math.floor(requestLimit / 2));
  let pixelsLeft = 32_000_000;
  let imagesLeft = Math.min(
    Math.floor(context / 4096),
    images?.maxPerMessage ?? Infinity,
    images?.maxPerRequest ?? Infinity,
  );
  const limits = imageLimits(model);

  async function image(reader: BinaryReader, size: number, mimeType: string): Promise<Preview> {
    if (model?.input && !model.input.includes("image"))
      return { note: "No preview: text-only model." };
    if (size > MAX_IMAGE_PREVIEW_BYTES) return { note: "No preview: image too large." };
    if (imagesLeft <= 0 || size > imageBytes || encodedBytes <= 0)
      return { note: "Image preview budget exhausted." };
    const header = await reader.read(0, Math.min(size, IMAGE_HEADER_BYTES), BACKGROUND_CONTEXT);
    if (!header.ok) return unavailable;
    const pixels = imagePreviewPixels(header.value);
    if (!pixels || pixels > pixelsLeft)
      return { note: "No preview: unsupported image or pixel limit exceeded." };
    imagesLeft--;
    imageBytes -= size;
    pixelsLeft -= pixels;
    const body =
      size <= IMAGE_HEADER_BYTES ? header : await reader.read(0, size, BACKGROUND_CONTEXT);
    if (!body.ok || body.value.length !== size || imagePreviewPixels(body.value) !== pixels)
      return unavailable;
    const result = await fitImage(
      body.value,
      mimeType,
      { ...limits, maxBytes: Math.min(limits.maxBytes, encodedBytes) },
      processor,
    );
    if (result.kind === "omitted") return { note: result.note };
    if (result.image.data.length > encodedBytes) return { note: "Image preview budget exhausted." };
    encodedBytes -= result.image.data.length;
    return { note: ["Image preview follows.", ...result.notes].join(" "), part: result.image };
  }

  return async (reader: BinaryReader, size: number, mimeType?: string): Promise<Preview> => {
    if (size === 0) return { note: "Empty file." };
    if (mimeType?.startsWith("image/")) return image(reader, size, mimeType);
    if (
      mimeType &&
      !/^(text\/|application\/(json|xml|javascript|yaml|octet-stream))/.test(mimeType)
    )
      return { note: "No preview: binary file." };
    if (!textBytes) return { note: "Text preview budget exhausted." };
    const length = Math.min(size, textBytes, MAX_TEXT_PREVIEW_BYTES);
    const bytes = await reader.read(0, length, BACKGROUND_CONTEXT);
    if (!bytes.ok || bytes.value.length !== length) return unavailable;
    textBytes -= length;
    const truncated = length < size;
    try {
      if (!bytes.value.includes(0)) {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.value, {
          stream: truncated,
        });
        return {
          note: truncated ? `Text preview truncated at ${length} bytes.` : "Text preview follows.",
          part: { type: "text", text },
        };
      }
    } catch {
      return { note: "No preview: not UTF-8 text." };
    }
    return { note: "No preview: binary file." };
  };
}
