import type { SmokeTestModelResponse } from "@eevee/protocol";
import { FlaskConical } from "lucide-react";
import { useState } from "react";
import { api, useAction } from "../api.ts";
import type { Problem } from "../error-messages.ts";
import { useI18n } from "../i18n.tsx";
import { failureLabels } from "../run-feedback.ts";

function smokeTestProblem({ ok, error }: SmokeTestModelResponse): Problem | undefined {
  if (ok) return undefined;
  const [text] = failureLabels(undefined, error);
  return { text, ...(error && { detail: error }) };
}

export function useModelTest(provider: string, id: string) {
  const [result, setResult] = useState<SmokeTestModelResponse>();
  const action = useAction();
  return {
    busy: action.busy,
    result,
    problem: action.error || (result && smokeTestProblem(result)),
    run: () => {
      setResult(undefined);
      void action.run(async () => setResult(await api.testProviderModel(provider, id)));
    },
  };
}

export function ModelTestResult({ result, problem }: ReturnType<typeof useModelTest>) {
  const { t, locale } = useI18n();
  if (!problem && !result) return null;
  return (
    <span
      className="provider-model-result"
      role="status"
      data-status={problem ? "failed" : "finished"}
    >
      {problem || !result
        ? t("Failed")
        : `${t("Passed")} · ${t("{count} ms", {
            count: Math.round(result.totalMs).toLocaleString(locale),
          })}`}
    </span>
  );
}

export function ModelTestButton({
  test,
  label,
}: {
  test: ReturnType<typeof useModelTest>;
  label?: string;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="button"
      disabled={test.busy}
      aria-label={label}
      onClick={test.run}
    >
      <FlaskConical /> {t(test.busy ? "Testing…" : "Test")}
    </button>
  );
}
