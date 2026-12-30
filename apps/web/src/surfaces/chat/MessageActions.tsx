import { Copy } from "lucide-react";
import type { ReactNode } from "react";
import { useLocale } from "../../i18n.ts";
import { errorToast, IconButton, pushToast } from "../../ui/index.ts";
import { labels, timeOf } from "./labels.ts";

export async function copyText(text: string, t: (typeof labels)[keyof typeof labels]) {
  try {
    await navigator.clipboard.writeText(text);
    pushToast({ title: t.copied, tone: "success" });
  } catch (error) {
    errorToast(t.copyFailed, error);
  }
}

export function MessageActions({
  side,
  at,
  text,
  meta,
  children,
}: {
  side: "start" | "end";
  at?: number;
  text?: string;
  meta?: string;
  children?: ReactNode;
}) {
  const locale = useLocale();
  const t = labels[locale];
  return (
    <footer className="ct-actions" data-side={side}>
      {text && (
        <IconButton aria-label={t.copy} size="sm" onClick={() => void copyText(text, t)}>
          <Copy size={14} />
        </IconButton>
      )}
      {children}
      {at !== undefined && (
        <time dateTime={new Date(at).toISOString()} title={meta}>
          {timeOf(locale, at)}
        </time>
      )}
    </footer>
  );
}
