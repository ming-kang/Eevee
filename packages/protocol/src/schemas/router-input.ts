import {
  arr,
  int,
  lit,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";
import { AnnotationSchema } from "../annotations.ts";
import { API_PREFIX, type ProjectId, validateWithSchema, WorkspaceKeySchema } from "./common.ts";

export const INPUT_ENTRY_KIND = "eevee.input";
export const MAX_ASSET_BYTES = 500_000_000;
export const AssetIdSchema = str({
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
});
const RequestIdSchema = str({ pattern: "^[A-Za-z0-9._:-]{1,128}$" });
const size = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const path = str({ minLength: 1, pattern: "^[^\\x00]+$" });
const name = str({ minLength: 1, maxLength: 1024, pattern: "^[^\\x00\\r\\n]+$" });
const mimeType = str({ minLength: 1, maxLength: 255, pattern: "^[^\\x00\\r\\n]+$" });
const asset = { name, mimeType, size: int({ minimum: 0, maximum: MAX_ASSET_BYTES }) };
export const UploadAssetRequestSchema = obj({ requestId: RequestIdSchema, ...asset });
export type UploadAssetRequest = Static<typeof UploadAssetRequestSchema>;
export const AssetAttachmentSchema = obj({ kind: lit("asset"), assetId: AssetIdSchema, ...asset });
export type AssetAttachment = Static<typeof AssetAttachmentSchema>;
export const ProjectAssetUsageSchema = obj({
  boundBytes: size,
  boundCount: size,
  unbound: arr(AssetAttachmentSchema),
});
export type ProjectAssetUsage = Static<typeof ProjectAssetUsageSchema>;

export function assetUrl(projectId: ProjectId, assetId: string): string {
  return `${API_PREFIX}/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(assetId)}`;
}

export const MessageAttachmentSchema = union([
  AssetAttachmentSchema,
  obj({ kind: lit("local"), path, name, size, modifiedAt: num(), mimeType: opt(mimeType) }),
  obj({
    kind: lit("workspace"),
    workspace: WorkspaceKeySchema,
    path,
    name: opt(name),
    mimeType: opt(mimeType),
    size: opt(size),
    modifiedAt: opt(num()),
  }),
]);
export type MessageAttachment = Static<typeof MessageAttachmentSchema>;

const draft = {
  text: str(),
  pastes: opt(arr(obj({ name, length: size }))),
  annotations: opt(arr(AnnotationSchema)),
  attachments: opt(arr(MessageAttachmentSchema)),
};
export const RouterDraftSchema = obj(draft);
export type RouterDraft = Static<typeof RouterDraftSchema>;
const RouterInputDataSchema = obj({
  ...draft,
  requestId: opt(RequestIdSchema),
  files: opt(arr(MessageAttachmentSchema)),
});
export type RouterInputData = Static<typeof RouterInputDataSchema>;

export function routerInputData(
  entry: { readonly kind: string; readonly data?: unknown } | undefined,
): RouterInputData | undefined {
  if (entry?.kind !== INPUT_ENTRY_KIND) return;
  const result = validateWithSchema(RouterInputDataSchema, entry.data);
  return result.ok ? result.value : undefined;
}

const submissionId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const WithdrawRouterInputRequestSchema = obj({ id: submissionId });
export const RestoreRouterInputsResponseSchema = obj({
  restored: arr(obj({ id: submissionId, ...draft })),
});
export type RestoreRouterInputsResponse = Static<typeof RestoreRouterInputsResponseSchema>;

const InputModeSchema = oneOf(["steer", "followUp"]);
export type InputMode = Static<typeof InputModeSchema>;
const submission = {
  ...draft,
  text: opt(str()),
  requestId: opt(RequestIdSchema),
  returnId: opt(submissionId),
  mode: opt(InputModeSchema),
};
export const SendMessageRequestSchema = union([
  obj({ ...submission, text: str({ minLength: 1 }) }),
  obj({ ...submission, attachments: arr(MessageAttachmentSchema, { minItems: 1 }) }),
  obj({ ...submission, annotations: arr(AnnotationSchema, { minItems: 1 }) }),
]);
export type SendMessageRequest = Static<typeof SendMessageRequestSchema>;
export const SendRouterMessageResponseSchema = obj({
  ok: lit(true),
  requestId: opt(RequestIdSchema),
  submissionId: opt(submissionId),
  mode: opt(InputModeSchema),
  deduplicated: opt(lit(true)),
});
export type SendRouterMessageResponse = Static<typeof SendRouterMessageResponseSchema>;
