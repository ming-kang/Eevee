import { AlertCircle } from "lucide-react";
import type { ReactNode } from "react";
import { errorDetail } from "../lib/errors.ts";
import { Button } from "./button.tsx";
import { useUiLabels } from "./labels.ts";

export { Spinner } from "./spinner.tsx";

export type EmptyStateProps = {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
};
export function EmptyState({ title, description, action, icon }: EmptyStateProps) {
  return (
    <div className="ui-empty">
      {icon}
      <strong>{title}</strong>
      {description && <div>{description}</div>}
      {action}
    </div>
  );
}

export type ErrorBannerProps = { error: unknown; title?: ReactNode; onRetry?: () => void };
export function ErrorBanner({ error, title, onRetry }: ErrorBannerProps) {
  const labels = useUiLabels();
  return (
    <div className="ui-error" role="alert">
      <AlertCircle size={16} aria-hidden="true" />
      <div>
        {title && <strong>{title}</strong>}
        <div>{errorDetail(error)}</div>
      </div>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          {labels.retry}
        </Button>
      )}
    </div>
  );
}
