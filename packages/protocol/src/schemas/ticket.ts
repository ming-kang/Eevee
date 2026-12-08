import {
  arr,
  int,
  lit,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
} from "@earendil-works/pi-schema";
import { WorkerIdSchema } from "./common.ts";

export const TicketIdSchema = str({ pattern: "^tk-[a-z0-9]{8}$" });
export type TicketId = Static<typeof TicketIdSchema>;

export const TicketStatusSchema = oneOf(["open", "done"]);
export type TicketStatus = Static<typeof TicketStatusSchema>;

export const TicketSchema = obj({
  id: TicketIdSchema,
  title: str({ minLength: 1 }),
  body: str(),
  progress: opt(str()),
  profile: opt(str({ minLength: 1 })),
  status: TicketStatusSchema,
  workerId: opt(WorkerIdSchema),
  assignmentGeneration: int({ minimum: 0 }),
  createdAt: num(),
  updatedAt: num(),
  revision: int({ minimum: 1 }),
});
export type Ticket = Static<typeof TicketSchema>;

export const CreateTicketProperties = {
  title: str({ minLength: 1 }),
  body: opt(str()),
  profile: opt(str({ minLength: 1 })),
} as const;
export const CreateTicketRequestSchema = obj(CreateTicketProperties);
export type CreateTicketRequest = Static<typeof CreateTicketRequestSchema>;

export const UpdateTicketProperties = {
  title: opt(str({ minLength: 1 })),
  body: opt(str()),
  progress: opt(str()),
  profile: opt(nullable(str())),
  status: opt(TicketStatusSchema),
} as const;
export const UpdateTicketRequestSchema = obj({
  ...UpdateTicketProperties,
  expectedRevision: opt(int({ minimum: 1 })),
});
export type UpdateTicketRequest = Static<typeof UpdateTicketRequestSchema>;

export const TicketResponseSchema = obj({ ticket: TicketSchema });
export type TicketResponse = Static<typeof TicketResponseSchema>;
export const ListTicketsResponseSchema = obj({ tickets: arr(TicketSchema) });
export type ListTicketsResponse = Static<typeof ListTicketsResponseSchema>;
export const DeleteTicketResponseSchema = obj({ ok: lit(true), id: TicketIdSchema });
export type DeleteTicketResponse = Static<typeof DeleteTicketResponseSchema>;
