import { LoaderCircle } from "lucide-react";
import { useUiLabels } from "./labels.ts";

export function Spinner({ label, size = 16 }: { label?: string; size?: number }) {
  const labels = useUiLabels();
  return (
    <span className="ui-spinner" role="status" aria-label={label ?? labels.loading}>
      <LoaderCircle size={size} aria-hidden="true" />
    </span>
  );
}
