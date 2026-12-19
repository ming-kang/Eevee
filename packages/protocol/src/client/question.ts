import type { ProjectId } from "../ids.ts";
import type { QuestionId } from "../schemas/common.ts";
import {
  type AnswerQuestionRequest,
  QuestionLocationSchema,
  type RouterQuestionResponse,
  RouterQuestionResponseSchema,
} from "../schemas/question.ts";
import type { HttpTransport } from "./transport.ts";

export function createQuestionClient(transport: HttpTransport) {
  return {
    getQuestion(
      projectId: ProjectId,
      questionId: QuestionId,
      signal?: AbortSignal,
    ): Promise<RouterQuestionResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/questions/${encodeURIComponent(questionId)}`,
        RouterQuestionResponseSchema,
        signal,
      );
    },

    locateQuestion(projectId: ProjectId, questionId: QuestionId, signal?: AbortSignal) {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/questions/${encodeURIComponent(questionId)}/location`,
        QuestionLocationSchema,
        signal,
      );
    },

    answerQuestion(
      projectId: ProjectId,
      questionId: QuestionId,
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
