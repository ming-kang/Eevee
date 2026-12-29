import { LIMITS } from "@eevee/genui";
import { Fragment, useMemo } from "react";
import { useI18n } from "../i18n.tsx";
import { Input } from "./controls.tsx";
import { textChanges } from "./diff-data.ts";
import type { GenuiProps } from "./props.ts";
import { Tabs, TabsPanel } from "./tabs.tsx";

function Changes({ before, after }: GenuiProps<"Diff">) {
  const { t, locale } = useI18n();
  const pieces = useMemo(() => textChanges(before, after, locale), [before, after, locale]);
  if (before === after) return <p className="genui-diff">{t("No changes.")}</p>;
  return (
    <>
      <p className="genui-diff">
        {pieces.map(({ kind, text }, index) => {
          if (kind === "same") return text;
          const Mark = kind === "added" ? "ins" : "del";
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: repeated edits have only their position.
            <Fragment key={index}>
              <span className="sr-only select-none">
                {t(kind === "added" ? "Inserted" : "Removed")}{" "}
              </span>
              <Mark>{text}</Mark>
            </Fragment>
          );
        })}
      </p>
      <div className="genui-diff genui-diff-key" aria-hidden="true">
        {pieces.some(({ kind }) => kind === "removed") && <del>{t("Removed")}</del>}
        {pieces.some(({ kind }) => kind === "added") && <ins>{t("Inserted")}</ins>}
      </div>
    </>
  );
}

export function Diff({ before, after, label, onChange }: GenuiProps<"Diff">) {
  const { t } = useI18n();
  const editing = label && onChange;
  if (before === after && !editing) return <p className="genui-diff">{before}</p>;
  return (
    <Tabs label={t("Compare versions")}>
      <TabsPanel value="changes" label={t("Changes")}>
        <Changes before={before} after={after} />
      </TabsPanel>
      <TabsPanel value="original" label={t("Original")}>
        <p className="genui-diff">{before}</p>
      </TabsPanel>
      <TabsPanel value="revised" label={t(editing ? "Edit revision" : "Revised")}>
        {label && onChange ? (
          <Input
            label={label}
            rows={6}
            value={after}
            maxLength={LIMITS.revisionChars}
            onChange={onChange}
          />
        ) : (
          <p className="genui-diff">{after}</p>
        )}
      </TabsPanel>
    </Tabs>
  );
}
