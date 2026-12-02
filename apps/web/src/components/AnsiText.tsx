import { type CSSProperties, Fragment, memo, useMemo } from "react";
import { type AnsiStyle, parseAnsi } from "../lib/ansi.ts";

function styleToProps(style: AnsiStyle): {
  readonly className?: string;
  readonly inlineStyle?: CSSProperties;
} {
  const classes: string[] = [];
  const css: CSSProperties = {};

  if (style.bold) classes.push("ev-ansi-bold");
  if (style.dim) classes.push("ev-ansi-dim");
  if (style.italic) classes.push("ev-ansi-italic");
  if (style.underline) classes.push("ev-ansi-underline");
  if (style.strike) classes.push("ev-ansi-strike");

  if (style.fg) {
    if (style.fg.kind === "named") classes.push(`ev-ansi-fg-${style.fg.name}`);
    else css.color = style.fg.css;
  }
  if (style.bg) {
    if (style.bg.kind === "named") classes.push(`ev-ansi-bg-${style.bg.name}`);
    else css.backgroundColor = style.bg.css;
  }

  const hasInline = css.color !== undefined || css.backgroundColor !== undefined;
  return {
    ...(classes.length > 0 ? { className: classes.join(" ") } : {}),
    ...(hasInline ? { inlineStyle: css } : {}),
  };
}

export const AnsiText = memo(function AnsiText({ text }: { readonly text: string }) {
  const spans = useMemo(() => parseAnsi(text), [text]);
  if (spans.length === 0) return null;
  if (spans.length === 1 && Object.keys(spans[0]?.style ?? {}).length === 0) {
    return <>{spans[0]?.text}</>;
  }

  let offset = 0;
  return (
    <>
      {spans.map((span) => {
        const key = offset;
        offset += span.text.length;
        const { className, inlineStyle } = styleToProps(span.style);
        if (!className && !inlineStyle) {
          return <Fragment key={key}>{span.text}</Fragment>;
        }
        return (
          <span key={key} className={className} style={inlineStyle}>
            {span.text}
          </span>
        );
      })}
    </>
  );
});
