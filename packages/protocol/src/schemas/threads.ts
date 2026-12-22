import { arr, int, num, obj, opt, type Static, str } from "@earendil-works/pi-schema";

export const FileThreadsQuerySchema = obj({
  path: str({ minLength: 1 }),
  workspace: opt(str({ minLength: 1 })),
});
export type FileThreadsQuery = Static<typeof FileThreadsQuerySchema>;

const message = { entryId: int({ minimum: 1 }), at: num(), text: str() };

const FileExchangeSchema = obj({ ...message, replies: arr(obj(message)) });
export type FileExchange = Static<typeof FileExchangeSchema>;

export const FileThreadsResponseSchema = obj({ exchanges: arr(FileExchangeSchema) });
export type FileThreadsResponse = Static<typeof FileThreadsResponseSchema>;
