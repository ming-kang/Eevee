/** "loading" keeps text free of claims about a Ticket; an unknown value would take both sides of every condition. */
export const placeholderTicket = (id: string) => ({
  state: "loading",
  id,
  title: id,
  status: "unknown",
  activity: "",
  waitingForUser: false,
  todoProgress: { total: 0, completed: 0 },
  preview: "",
  lastReply: "",
});
