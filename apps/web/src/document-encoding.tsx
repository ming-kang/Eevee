import { encodingNames, TEXT_ENCODINGS, type TextEncoding } from "./document-text.ts";
import { useI18n } from "./i18n.tsx";
import { Select } from "./select.tsx";

export function DocumentEncoding({
  encoding,
  choose,
}: {
  encoding: TextEncoding;
  choose: (encoding: TextEncoding) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="file-diff-banner document-encoding">
      <span>{t("Not UTF-8, so it’s read-only here. Read as")}</span>
      <Select
        variant="compact"
        className="w-44"
        ariaLabel={t("Text encoding")}
        value={encoding}
        options={TEXT_ENCODINGS.map((value) => ({ value, label: encodingNames[value] }))}
        onChange={(value) => {
          const next = TEXT_ENCODINGS.find((known) => known === value);
          if (next) choose(next);
        }}
      />
    </div>
  );
}
