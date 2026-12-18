import type { QuestionId } from "../schemas/common.ts";
import {
  type AnswerQuestionRequest,
  type RouterQuestionResponse,
  RouterQuestionResponseSchema,
} from "../schemas/question.ts";
import type { HttpTransport } from "./transport.ts";

export function createQuestionClient(transport: HttpTransport) {
  return {
    getQuestion(
      projectId: string,
      questionId: QuestionId | string,
      signal?: AbortSignal,
    ): Promise<RouterQuestionResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/questions/${encodeURIComponent(questionId)}`,
        RouterQuestionResponseSchema,
        signal,
      );
    },

    answerQuestion(
      projectId: string,
      questionId: QuestionId | string,
      input: AnswerQuestionRequest,
      signal?: AbortSignal,
    ): Promise<RouterQuestionResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/questions/${encodeURIComponent(questionId)}/answer`,
        RouterQuestionResponseSchema,
        input,
        signal,
      );
    },
  };
}
