import type { Ref } from "react";
import { MatchedText } from "./matched-text.tsx";

export type MenuRow = {
  readonly key: string;
  readonly main: string;
  readonly aside?: string;
  readonly title?: string;
};

export type MenuGroup = {
  readonly key: string;
  readonly label?: string;
  readonly rows: readonly MenuRow[];
};

export const menuRowId = (menu: string, row: number) => `${menu}-${row}`;

export function ComposerMenu({
  id,
  ref,
  label,
  groups,
  selected,
  query,
  note,
  alert,
  activate,
  pick,
}: {
  id: string;
  ref: Ref<HTMLDivElement>;
  label: string;
  groups: readonly MenuGroup[];
  selected: number;
  query: string;
  note?: string;
  alert?: string;
  activate: (row: number) => void;
  pick: (row: number) => void;
}) {
  let row = 0;
  return (
    <div className="suggestions" ref={ref}>
      <div role="listbox" id={id} aria-label={label}>
        {groups.map(({ key, label, rows }) => {
          if (!rows.length) return null;
          return (
            <fieldset className="suggestion-group" aria-label={label} key={key}>
              {label && <h2 role="presentation">{label}</h2>}
              {rows.map((item) => {
                const index = row++;
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    className="row"
                    tabIndex={-1}
                    id={menuRowId(id, index)}
                    title={item.title}
                    aria-selected={index === selected}
                    onPointerMove={(event) => {
                      if (event.pointerType !== "touch" && selected !== index) activate(index);
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => pick(index)}
                  >
                    <span className="truncate">
                      <MatchedText text={item.main} query={query} />
                    </span>
                    {item.aside && <small className="truncate">{item.aside}</small>}
                  </button>
                );
              })}
            </fieldset>
          );
        })}
      </div>
      {note && (
        <p className="suggestion-note" role="status">
          {note}
        </p>
      )}
      {alert && (
        <p className="suggestion-note" role="alert">
          {alert}
        </p>
      )}
    </div>
  );
}
