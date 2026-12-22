import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useAction } from "./api.ts";
import { type Problem, problemDetail, problemText } from "./error-messages.ts";
import { type FieldIssues, type FieldsByCode, fieldIssues } from "./form-errors.ts";
import { useI18n } from "./i18n.tsx";
import { ProblemDetails } from "./problem-details.tsx";

export function FieldError({ id, message }: { id?: string; message?: string | Problem }) {
  const { t } = useI18n();
  return message ? (
    <div id={id} className="field-error" role="alert">
      {problemText(message, t)}
      <ProblemDetails detail={problemDetail(message)} />
    </div>
  ) : null;
}

function focusFirstInvalid(form: HTMLElement | null) {
  const field = form?.querySelector<HTMLElement>(
    '[aria-invalid="true"], button[data-invalid], [data-invalid] button',
  );
  if (!field) return;
  for (
    let details = field.closest("details");
    details;
    details = details.parentElement?.closest("details") ?? null
  )
    details.open = true;
  field.focus();
}

export function useFormAction(fieldsByCode: FieldsByCode = {}) {
  const { t } = useI18n();
  const action = useAction();
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  const submitter = useRef<Element>(null);
  const invalid = useRef(false);
  const [issues, setIssues] = useState<FieldIssues>({});
  useEffect(() => {
    if (!submitter.current || action.busy) return;
    if (invalid.current) focusFirstInvalid(ref.current);
    else if (document.activeElement === document.body && submitter.current instanceof HTMLElement)
      submitter.current.focus({ preventScroll: true });
    submitter.current = null;
    invalid.current = false;
  });

  function clear(field: string) {
    setIssues(({ [field]: _, ...rest }) => rest);
  }

  return {
    busy: action.busy,
    error: action.error,
    issues,
    clear,
    reset() {
      setIssues({});
      action.clear();
    },
    run(task: () => Promise<void>) {
      setIssues({});
      const active = document.activeElement;
      return action.run(async () => {
        try {
          await task();
        } catch (error) {
          const fields = fieldIssues(error, fieldsByCode);
          if (!fields) throw error;
          invalid.current = true;
          setIssues(fields);
        } finally {
          submitter.current = active;
        }
      });
    },
    issueText(field: string) {
      const issue = issues[field];
      return issue && problemText(issue, t);
    },
    errorId: (field: string) => `${id}-${field}`,
    field(field: string, message = issues[field]) {
      return {
        "data-field": field,
        "aria-invalid": message ? true : undefined,
        "aria-describedby": message ? `${id}-${field}` : undefined,
      };
    },
    props: {
      ref,
      noValidate: true,
      onChange(event: FormEvent<HTMLFormElement>) {
        if (!(event.target instanceof HTMLElement)) return;
        const field = event.target.dataset.field;
        if (field) clear(field);
      },
    },
  };
}

export type FormAction = ReturnType<typeof useFormAction>;
