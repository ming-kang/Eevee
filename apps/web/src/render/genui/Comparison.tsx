import { LIMITS, type ViewNode } from "@eevee/genui";
import { Fragment, useMemo, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { SegmentedControl } from "../../ui/index.ts";
import { labels } from "../labels.ts";
import { textChanges } from "./visual-data.ts";

type Mode = "diff" | "before" | "after" | "edit";

export function Comparison({ node }: { node: Exclude<ViewNode, string> }) {
  const locale = useLocale();
  const t = labels[locale];
  const [mode, setMode] = useState<Mode>("diff");
  const { onChange, label } = node.props;
  const before = String(node.props.before),
    after = String(node.props.after);
  const editable = typeof onChange === "function";
  const choices: Mode[] = ["diff", "before", "after"];
  if (editable) choices.push("edit");
  const current = mode === "edit" && !editable ? "diff" : mode;
  const changes = useMemo(
    () => (current === "diff" ? textChanges(before, after, locale) : []),
    [before, after, locale, current],
  );
  const title = String(label ?? t.comparison);
  function piece({ kind, text }: ReturnType<typeof textChanges>[number], index: number) {
    if (kind === "added") return <ins key={index}>{text}</ins>;
    if (kind === "removed") return <del key={index}>{text}</del>;
    return <Fragment key={index}>{text}</Fragment>;
  }
  return (
    <div className="md-compare md-g-stack">
      {typeof label === "string" && <strong>{title}</strong>}
      <SegmentedControl
        label={title}
        value={current}
        options={choices.map((value) => ({ value, label: t[value] }))}
        onChange={setMode}
      />
      {current === "edit" && editable ? (
        <textarea
          aria-label={title}
          rows={4}
          value={after}
          maxLength={LIMITS.revisionChars}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      ) : (
        <div>
          {current === "before" ? before : current === "after" ? after : changes.map(piece)}
        </div>
      )}
    </div>
  );
}
