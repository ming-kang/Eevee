import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { API_PREFIX, BLOB_ID_PATTERN } from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";

const BLOB_ID = new RegExp(BLOB_ID_PATTERN);

export type BlobContent = { readonly data: Buffer; readonly mimeType: string };

type InlineImage = Record<string, unknown> & { type: "image"; data: string; mimeType: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInlineImage(value: Record<string, unknown>): value is InlineImage {
  return (
    value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string"
  );
}

export function isBlobId(value: string): boolean {
  return BLOB_ID.test(value);
}

export function blobUrl(projectId: string, blobId: string): string {
  return `${API_PREFIX}/projects/${encodeURIComponent(projectId)}/blobs/${blobId}`;
}

export function sniffImageMime(data: Buffer): string {
  if (data.length >= 8 && data.readBigUInt64BE() === 0x89504e470d0a1a0an) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  const head = data.toString("latin1", 0, 12);
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return "application/octet-stream";
}

function writeBlob(dir: string, blobId: string, data: Buffer): void {
  const path = join(dir, blobId);
  if (existsSync(path)) return;
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${blobId}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, data, { flag: "wx" });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    if (!existsSync(path)) throw error;
  }
}

export class ProjectBlobStore {
  readonly #dir: string;
  readonly #projectId: string;
  readonly #projected = new WeakMap<object, Record<string, unknown>>();

  constructor(projectDir: string, projectId: string) {
    this.#dir = join(projectDir, "blobs");
    this.#projectId = projectId;
  }

  project<T>(value: T): T {
    return this.#project(value) as T;
  }

  async read(blobId: string): Promise<BlobContent> {
    if (!isBlobId(blobId)) {
      throw new EngineError(
        400,
        "invalid_blob_id",
        "Blob ID must be a lowercase SHA-256 hex digest",
      );
    }
    const data = await readFile(join(this.#dir, blobId)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new EngineError(404, "blob_not_found", `Blob ${blobId} not found`);
      }
      throw error;
    });
    return { data, mimeType: sniffImageMime(data) };
  }

  #project(value: unknown): unknown {
    if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      for (let index = 0; index < value.length; index++) {
        const item: unknown = value[index];
        const next = this.#project(item);
        if (next !== item) {
          copy ??= value.slice();
          copy[index] = next;
        }
      }
      return copy ?? value;
    }
    if (!isRecord(value)) return value;
    if (isInlineImage(value)) return this.#projectImage(value);
    let copy: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(value)) {
      const next = this.#project(item);
      if (next !== item) {
        copy ??= { ...value };
        copy[key] = next;
      }
    }
    return copy ?? value;
  }

  #projectImage(image: InlineImage): Record<string, unknown> {
    const cached = this.#projected.get(image);
    if (cached !== undefined) return cached;
    const { data: base64, ...rest } = image;
    const data = Buffer.from(base64, "base64");
    const blobId = createHash("sha256").update(data).digest("hex");
    try {
      writeBlob(this.#dir, blobId, data);
    } catch {
      return image;
    }
    const projected = {
      ...rest,
      blobId,
      blobUrl: blobUrl(this.#projectId, blobId),
      size: data.length,
    };
    this.#projected.set(image, projected);
    return projected;
  }
}
