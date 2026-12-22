import type { ApiErrorCode } from "@eevee/protocol";
import { type Problem, problemText, toProblem } from "./error-messages.ts";
import { translate } from "./i18n-core.ts";

export type FieldIssues = Readonly<Record<string, string | Problem>>;
export type FieldsByCode = Readonly<Partial<Record<ApiErrorCode, string>>>;

export class FieldErrors extends Error {
  readonly fields: FieldIssues;

  constructor(fields: FieldIssues, options?: ErrorOptions) {
    const [first] = Object.values(fields);
    super(first && problemText(first, translate.bind(undefined, "en")), options);
    this.name = "FieldErrors";
    this.fields = fields;
  }
}

export function checkFields(fields: Readonly<Record<string, string | Problem | undefined>>) {
  const failed = Object.entries(fields).filter(
    (entry): entry is [string, string | Problem] => entry[1] !== undefined,
  );
  if (failed.length) throw new FieldErrors(Object.fromEntries(failed));
}

export function fieldIssues(error: unknown, fieldsByCode: FieldsByCode): FieldIssues | undefined {
  if (error instanceof FieldErrors) return error.fields;
  const problem = toProblem(error);
  const field = Object.entries(fieldsByCode).find(([code]) => code === problem.code)?.[1];
  return field === undefined ? undefined : { [field]: problem };
}
