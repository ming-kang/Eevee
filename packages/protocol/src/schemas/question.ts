import { arr, bool, int, num, obj, opt, type Static, str } from "@earendil-works/pi-schema";
import { QuestionId, RouterQuestionStatusSchema, TicketId } from "./common.ts";

const QuestionOptionSchema = obj({
  label: str({ minLength: 1 }),
  description: opt(str()),
  preview: opt(str()),
});

export const QuestionItemSchema = obj({
  question: str({ minLength: 1 }),
  options: opt(arr(QuestionOptionSchema)),
  recommended: opt(
    str({ description: "Exact label of the recommended option, without a recommendation tag." }),
  ),
  multiSelect: opt(bool()),
});
export type QuestionItem = Static<typeof QuestionItemSchema>;

export const MAX_QUESTION_BYTES = 16 * 1024;

export const RouterQuestionSchema = obj({
  id: QuestionId.schema,
  ticketId: opt(TicketId.schema),
  items: arr(QuestionItemSchema, { minItems: 1 }),
  answers: opt(arr(str())),
  status: RouterQuestionStatusSchema,
  createdAt: num(),
  updatedAt: num(),
});
export type RouterQuestion = Static<typeof RouterQuestionSchema>;

const ANSWER_CHARS = 50_000;
export const AnswerQuestionRequestSchema = obj({
  answers: arr(str({ pattern: "\\S", maxLength: ANSWER_CHARS }), { minItems: 1 }),
});
export type AnswerQuestionRequest = Static<typeof AnswerQuestionRequestSchema>;

export const QuestionLocationSchema = obj({ entryId: opt(int({ minimum: 1 })) });
export type QuestionLocation = Static<typeof QuestionLocationSchema>;

export const RouterQuestionResponseSchema = obj({
  item: RouterQuestionSchema,
});
export type RouterQuestionResponse = Static<typeof RouterQuestionResponseSchema>;
