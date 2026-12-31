import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { arr, bool, int, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { createFileReader, errorMessage, isRecord } from "@eevee/agent";
import { guidePath, parseEeveeRef } from "@eevee/protocol";
import { ProjectIndexDoc } from "../docs.ts";
import { guideText } from "../guides.ts";
import type { RouterHistoryAccess } from "../history/records.ts";
import type { ProjectConfig } from "../project-config.ts";
import { type OpenInputAsset, openAssetFile, openLiveFile } from "./open-files.ts";
import { openRecord, resourceLines } from "./open-records.ts";
import { toolErrorResult } from "./tool-result.ts";

export type OpenDeps = {
  readonly config: () => ProjectConfig;
  readonly getIndex?: RouterHistoryAccess;
  readonly openAsset?: OpenInputAsset;
  readonly images?: ImageProcessor;
};

const parameters = obj({
  ref: str({ minLength: 1, description: "An eevee: reference in this project." }),
  as: opt(
    StringEnum(["content", "path"] as const, {
      description:
        "Show content (default) or get a local path for a file or directory without a view.",
    }),
  ),
  offset: opt(
    int({
      minimum: 1,
      description: "First line (1-based). Omit when the reference selects lines.",
    }),
  ),
  limit: opt(int({ minimum: 1, description: "Maximum lines or directory entries." })),
});
export type OpenArgs = Static<typeof parameters>;

const output = union([
  obj({
    text: str(),
    truncated: bool(),
    next: opt(obj({ ref: str(), offset: opt(int()) })),
    notice: opt(str()),
    links: opt(str()),
  }),
  obj({ unavailable: str() }),
  obj({ type: lit("image"), data: str(), mimeType: str() }, { open: true }),
  obj({ ref: str(), entries: arr(str()), truncated: bool(), entryLimitReached: opt(int()) }),
  obj({ ref: str(), path: str(), workingCopy: bool() }),
]);

export function parseOpenRef(ref: string) {
  if (!ref.startsWith("eevee:")) return;
  const guide = guidePath(ref);
  if (guide !== undefined) return { kind: "guide", guide } as const;
  const requestId = /^eevee:input\/([A-Za-z0-9._:-]{1,128})$/.exec(ref)?.[1];
  if (requestId) return { kind: "input", requestId } as const;
  const direct = parseEeveeRef(ref);
  if (direct) return direct;
  const at = ref.indexOf("?");
  if (at < 0) return;
  const ticket = parseEeveeRef(ref.slice(0, at));
  if (ticket?.kind === "ticket") return ticket;
}

export function createOpenTool(deps: OpenDeps) {
  const files = createFileReader(deps.images);
  return defineTool({
    name: "open",
    description: [
      "Open an Eevee reference: project files (eevee:work/), workspace files (eevee:ws-2/src/main.ts#L2-L5), a Ticket (eevee:t-1), a Worker with its latest reply (eevee:w-2), or an exact Worker message (eevee:w-2/m-4).",
      deps.getIndex && "Router messages: eevee:m-3. Original inputs: eevee:input/<requestId>.",
      "Project and workspace paths are live. Previews don't count as a local read for overwriting files.",
      "In scripts, text pages include truncated and, when available, next (the arguments for the next page).",
      deps.openAsset &&
        'For imported files (eevee:a-1), as: "path" creates a fresh temporary copy. The original stays unchanged.',
    ]
      .filter(Boolean)
      .join(" "),
    parameters,
    structuredOutputSchema: output,
    subject: ({ ref, as = "content" }, outcome) => {
      const fileRef = isRecord(outcome?.details) && outcome.details.fileRef;
      return { ref, as, ...(typeof fileRef === "string" && { fileRef }) };
    },
    async execute(args, api, context) {
      try {
        const ref = parseOpenRef(args.ref);
        if (!ref) throw new Error(`Invalid Eevee reference: ${args.ref}.`);
        if (
          "projectId" in ref &&
          ref.projectId !== undefined &&
          ref.projectId !== (await api.snapshot(ProjectIndexDoc, context))?.projectId
        )
          throw new Error("This link belongs to another project.");
        if (args.as === "path") {
          if (args.offset !== undefined || args.limit !== undefined)
            throw new Error("A path request cannot select lines.");
          if (ref.kind !== "asset" && ref.kind !== "file")
            throw new Error("This resource has no local path.");
        }
        switch (ref.kind) {
          case "guide":
            if (deps.config().genui === false)
              throw new Error("GenUI is turned off in Settings. Reply in Markdown.");
            return resourceLines(guideText(ref.guide), args);
          case "file":
            return await openLiveFile(ref, args, deps.config, files, api, context);
          case "asset":
            return await openAssetFile(ref, args, deps.openAsset, files, api, context);
          default:
            return await openRecord(ref, args, deps, api, context);
        }
      } catch (error) {
        return toolErrorResult(errorMessage(error));
      }
    },
  });
}
