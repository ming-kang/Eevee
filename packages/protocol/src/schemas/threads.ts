import { arr, int, num, obj, opt, type Static, str } from "@earendil-works/pi-schema";

import { AnnotationSchema } from "../annotations.ts";
import { WorkspaceKeySchema } from "./common.ts";

export const FileThreadsQuerySchema = obj({
  path: str({ minLength: 1 }),
  workspace: WorkspaceKeySchema,
});
export type FileThreadsQuery = Static<typeof FileThreadsQuerySchema>;

const message = { entryId: int({ minimum: 1 }), at: num(), text: str() };

const FileExchangeSchema = obj({
  ...message,
  annotations: opt(arr(AnnotationSchema)),
  replies: arr(obj(message)),
});
export type FileExchange = Static<typeof FileExchangeSchema>;

export const FileThreadsResponseSchema = obj({ exchanges: arr(FileExchangeSchema) });
export type FileThreadsResponse = Static<typeof FileThreadsResponseSchema>;
