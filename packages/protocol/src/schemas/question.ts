import { arr, bool, lit, num, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { QuestionIdSchema, RouterQuestionStatusSchema, TicketIdSchema } from "./common.ts";

const QuestionOptionSchema = obj({
  label: str({ minLength: 1 }),
  description: opt(str()),
  preview: opt(str()),
});
export type QuestionOption = Static<typeof QuestionOptionSchema>;

export const QuestionItemSchema = obj({
  question: str({ minLength: 1 }),
  options: opt(arr(QuestionOptionSchema)),
  recommended: opt(
    str({ description: "Exact label of the recommended option, without a recommendation tag." }),
  ),
  multiSelect: opt(bool()),
});
export type QuestionItem = Static<typeof QuestionItemSchema>;

export const RouterQuestionSchema = obj({
  partial: opt(lit(true)),
  id: QuestionIdSchema,
  ticketId: opt(TicketIdSchema),
  items: arr(QuestionItemSchema, { minItems: 1 }),
  answers: opt(arr(str())),
  status: RouterQuestionStatusSchema,
  createdAt: num(),
  updatedAt: num(),
});
export type RouterQuestion = Static<typeof RouterQuestionSchema>;

export const AnswerQuestionRequestSchema = obj({
  answers: arr(str({ pattern: "\\S" }), { minItems: 1 }),
});
export type AnswerQuestionRequest = Static<typeof AnswerQuestionRequestSchema>;

export const RouterQuestionResponseSchema = obj({
  item: RouterQuestionSchema,
});
export type RouterQuestionResponse = Static<typeof RouterQuestionResponseSchema>;
export type AnswerQuestionResponse = RouterQuestionResponse;
export const AnswerQuestionResponseSchema = RouterQuestionResponseSchema;
