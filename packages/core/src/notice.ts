import type { ConversationHandle, JsonObject, SubmissionId, Tx } from "@earendil-works/pi-durable";
import type { NoticeData } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND } from "./docs.ts";

export async function admitNotice(
  tx: Tx,
  conversation: ConversationHandle,
  input: {
    readonly content: string;
    readonly data: NoticeData;
    readonly requestId?: string;
    readonly whenBusy?: "followUp" | "steer";
    readonly onAbort?: "keep" | "withdraw";
  },
): Promise<SubmissionId> {
  return conversation.admit(tx, {
    type: "input",
    content: input.content,
    whenBusy: input.whenBusy ?? "followUp",
    onAbort: input.onAbort ?? "keep",
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    entry: {
      kind: NOTICE_ENTRY_KIND,
      data: input.data as unknown as JsonObject,
    },
  });
}
