import { arr, int, num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { ModelChoiceSchema, RunFailureSummarySchema, WorkerIdSchema } from "./common.ts";
import { EntryRefSchema } from "./inbox.ts";
import { TicketIdSchema } from "./ticket.ts";

export const WorkerStatusSchema = oneOf(["running", "stopping", "finished", "stopped", "failed"]);
export type WorkerStatus = Static<typeof WorkerStatusSchema>;

export const WorkerSchema = obj({
  id: WorkerIdSchema,
  conversationId: int({ minimum: 1 }),
  ticketId: opt(TicketIdSchema),
  description: opt(str()),
  status: WorkerStatusSchema,
  cwd: str({ minLength: 1 }),
  profile: opt(str()),
  model: opt(ModelChoiceSchema),
  report: opt(str()),
  reportRef: opt(EntryRefSchema),
  failure: opt(RunFailureSummarySchema),
  createdAt: num(),
  updatedAt: num(),
});
export type Worker = Static<typeof WorkerSchema>;

export const DispatchWorkerProperties = {
  ticketId: opt(TicketIdSchema),
  description: opt(str({ minLength: 1 })),
  prompt: str({ minLength: 1 }),
  resume: opt(WorkerIdSchema),
  profile: opt(str({ minLength: 1 })),
} as const;
export const DispatchWorkerRequestSchema = obj(DispatchWorkerProperties);
export type DispatchWorkerRequest = Static<typeof DispatchWorkerRequestSchema>;

export const MessageWorkerRequestSchema = obj({
  content: str({ minLength: 1 }),
});
export type MessageWorkerRequest = Static<typeof MessageWorkerRequestSchema>;

export const WorkerResponseSchema = obj({ worker: WorkerSchema });
export type WorkerResponse = Static<typeof WorkerResponseSchema>;
export const ListWorkersResponseSchema = obj({ workers: arr(WorkerSchema) });
export type ListWorkersResponse = Static<typeof ListWorkersResponseSchema>;
