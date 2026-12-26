import { UNKNOWN } from "./values.ts";

/** Every value a field with fixed choices can have. */
export const TICKET_VALUES = {
  state: ["ready", "loading", "missing"],
  status: ["open", "closed", "unknown"],
  activity: ["running", "idle", ""],
} as const;

type Choice<Name extends keyof typeof TICKET_VALUES> = (typeof TICKET_VALUES)[Name][number];

/** What `useTicket` returns. */
export type TicketView = {
  readonly state: Choice<"state">;
  readonly id: string;
  readonly title: string;
  readonly status: Choice<"status">;
  readonly activity: Choice<"activity">;
  readonly waitingForUser: boolean;
  readonly todoProgress: { readonly total: number; readonly completed: number };
  readonly preview: string;
  readonly lastReply: string;
};

export const absentTicket = (id: string, state: "loading" | "missing"): TicketView => ({
  state,
  id,
  title: id,
  status: "unknown",
  activity: "",
  waitingForUser: false,
  todoProgress: { total: 0, completed: 0 },
  preview: "",
  lastReply: "",
});

/** "loading" keeps text free of claims about a Ticket; an unknown value would take both sides of every condition. */
export const placeholderTicket = (id: string) => absentTicket(id, "loading");

const hide = (value: unknown): unknown =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value).map(([key, field]) => [key, hide(field)]))
    : UNKNOWN;

/** Its fields are known, their values are not. */
export const unknownTicket = (id: string) => ({
  ...(hide(absentTicket(id, "loading")) as Readonly<Record<keyof TicketView, unknown>>),
  id,
});

export const isTicketId = (id: string) => /^t-[1-9]\d{0,14}$/.test(id);
