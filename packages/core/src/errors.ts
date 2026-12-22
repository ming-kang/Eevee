import { type ApiErrorCode, CodedError } from "@eevee/protocol";

export class ProjectError<C extends ApiErrorCode = ApiErrorCode> extends CodedError<C> {
  override readonly name = "ProjectError";
}
