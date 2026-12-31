import type { ReactNode } from "react";
import { useLocale } from "../../i18n.ts";
import { InlineCopyButton } from "../../ui/copy-button.tsx";
import { labels, timeOf } from "./labels.ts";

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
        <InlineCopyButton
          text={text}
          label={t.copy}
          copiedLabel={t.copied}
          errorLabel={t.copyFailed}
        />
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
