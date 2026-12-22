import type { ModelChoice, ModelInfo, ThinkingLevel } from "@eevee/protocol";
import { Check, ChevronDown, ChevronRight, Search, Settings2 } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import {
  directModelChoice,
  groupModels,
  isPointInSafeTriangle,
  modelKey,
  pickerKey,
  thinkingLevelLabel,
  thinkingLevels,
} from "./model-picker-core.ts";
import { usePickerPopover } from "./picker-popover.ts";

const SUBMENU_WIDTH = 150;
const SUBMENU_GAP = 6;
const VIEWPORT_MARGIN = 8;
const HOVER_GRACE = 160;

type Submenu = {
  row: number;
  inline: boolean;
  left?: number;
  top?: number;
  bridge?: CSSProperties;
};

export function ModelCascader({
  models,
  value,
  onChange,
  allowDefault,
  emptyLabel,
  manage,
  disabled,
  label: field,
  note,
  error,
}: {
  models: readonly ModelInfo[];
  value: ModelChoice | null;
  onChange: (choice: ModelChoice | null) => void;
  allowDefault?: boolean;
  emptyLabel?: LocaleKey;
  manage?: () => void;
  disabled?: boolean;
  label?: string;
  note?: LocaleKey;
  error?: string;
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover("down", 276);
  const id = useId();
  const [query, setQuery] = useState("");
  const [submenu, setSubmenu] = useState<Submenu>();
  const search = useRef<HTMLInputElement>(null);
  const levelsElement = useRef<HTMLFieldSetElement>(null);
  const anchor = useRef<{ x: number; y: number } | undefined>(undefined);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const requestedLevel = useRef<number | undefined>(undefined);
  const groups = useMemo(() => (open ? groupModels(models, query) : []), [open, models, query]);
  const rows = useMemo(() => {
    if (!open) return [];
    const list: (ModelInfo | null)[] = [];
    if (allowDefault && !query.trim()) list.push(null);
    for (const group of groups) {
      for (const model of group.models) list.push(model);
    }
    return list;
  }, [open, allowDefault, query, groups]);
  const current = useMemo(
    () =>
      value
        ? models.find((model) => model.provider === value.provider && model.id === value.modelId)
        : undefined,
    [models, value],
  );
  const label = [
    current?.name ?? value?.modelId ?? t(emptyLabel ?? (allowDefault ? "Default" : "Choose model")),
    value?.thinkingLevel && (current ? current.reasoning : true)
      ? thinkingLevelLabel(value.thinkingLevel)
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const rowButton = (row: number) =>
    popover.current?.querySelector<HTMLButtonElement>(`[data-model-row="${row}"]`);
  const isCurrent = (model: ModelInfo | null) =>
    model ? model.provider === value?.provider && model.id === value.modelId : value === null;

  useLayoutEffect(() => {
    if (open) search.current?.focus({ preventScroll: true });
  }, [open]);
  useLayoutEffect(() => {
    if (submenu && requestedLevel.current !== undefined) {
      levelsElement.current?.querySelectorAll("button")[requestedLevel.current]?.focus();
      requestedLevel.current = undefined;
    }
  }, [submenu]);
  useEffect(() => () => clearTimeout(pending.current), []);

  function setMenu(row: number, inline = false) {
    clearTimeout(pending.current);
    const levels = thinkingLevels(rows[row] ?? undefined);
    const button = rowButton(row);
    const primary = popover.current?.getBoundingClientRect();
    if (levels.length < 2 || !button || !primary) {
      setSubmenu(undefined);
      return;
    }
    const viewport = document.documentElement;
    const right = primary.right + SUBMENU_GAP;
    const left = primary.left - SUBMENU_GAP - SUBMENU_WIDTH;
    if (
      inline ||
      (right + SUBMENU_WIDTH + VIEWPORT_MARGIN > viewport.clientWidth && left < VIEWPORT_MARGIN)
    ) {
      setSubmenu({ row, inline: true });
      return;
    }
    const flipped = right + SUBMENU_WIDTH + VIEWPORT_MARGIN > viewport.clientWidth;
    const rect = button.getBoundingClientRect();
    const height = levels.length * 30 + 9;
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.top - 4, viewport.clientHeight - height - VIEWPORT_MARGIN),
    );
    const leftPos = (flipped ? left : right) - primary.left;
    const topPos = top - primary.top;
    setSubmenu({
      row,
      inline: false,
      left: leftPos,
      top: topPos,
      bridge: {
        left: (flipped ? left + SUBMENU_WIDTH - 1 : primary.right - 1) - primary.left,
        top: Math.min(rect.top, top) - primary.top,
        height: Math.max(rect.bottom, top + height) - Math.min(rect.top, top),
      },
    });
  }

  function choose(row: number, level?: ThinkingLevel) {
    const model = rows[row];
    if (model && !model.available) return;
    clearTimeout(pending.current);
    close(true);
    if (model === null) onChange(null);
    if (model)
      onChange(
        level
          ? { provider: model.provider, modelId: model.id, thinkingLevel: level }
          : directModelChoice(model, value),
      );
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "touch" || !matchMedia("(hover: hover)").matches || submenu?.inline)
      return;
    if (!(event.target instanceof Element)) return;
    if (event.target.closest(".model-levels, .picker-hover-bridge")) {
      clearTimeout(pending.current);
      return;
    }
    const target = event.target.closest<HTMLElement>("[data-model-slot]");
    const row = target ? Number(target.dataset.modelSlot) : -1;
    const point = { x: event.clientX, y: event.clientY };
    if (submenu?.row === row) {
      clearTimeout(pending.current);
      anchor.current = point;
      return;
    }
    const rect = levelsElement.current?.getBoundingClientRect();
    clearTimeout(pending.current);
    if (submenu && anchor.current && rect && isPointInSafeTriangle(point, anchor.current, rect)) {
      pending.current = setTimeout(() => {
        anchor.current = point;
        setMenu(row);
      }, HOVER_GRACE);
      return;
    }
    anchor.current = point;
    if (row >= 0 || submenu) setMenu(row);
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!(event.target instanceof HTMLElement) || event.nativeEvent.isComposing) return;
    if (event.target.closest("[data-picker-action]")) return;
    const inLevels = event.target.dataset.level;
    const row =
      inLevels !== undefined ? (submenu?.row ?? -1) : Number(event.target.dataset.modelRow ?? -1);
    const levels = thinkingLevels(rows[row] ?? undefined);
    const command = pickerKey(
      event.key,
      { row, level: inLevels === undefined ? null : Number(inLevels) },
      rows.length,
      levels.length,
      Math.max(
        0,
        levels.findIndex(
          (level) =>
            level === (rows[row] && isCurrent(rows[row]) ? value?.thinkingLevel : undefined),
        ),
      ),
    );
    if (!command) {
      if (event.key === "Enter" && event.target === search.current) {
        event.preventDefault();
        if (query.trim()) choose(rows.findIndex((model) => model?.available));
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    clearTimeout(pending.current);
    if (command.kind === "select") {
      choose(
        command.focus.row,
        command.focus.level === null ? undefined : levels[command.focus.level],
      );
    } else if (command.focus.level === null) {
      setSubmenu(undefined);
      rowButton(command.focus.row)?.focus();
    } else if (event.key === "ArrowRight") {
      requestedLevel.current = command.focus.level;
      setMenu(command.focus.row, matchMedia("(hover: none)").matches);
    } else {
      levelsElement.current?.querySelectorAll("button")[command.focus.level]?.focus();
    }
  }

  function levelMenu(inline: boolean) {
    if (!submenu || submenu.inline !== inline) return null;
    const model = rows[submenu.row];
    if (!model) return null;
    return (
      <fieldset
        className="picker-surface model-levels"
        data-inline={inline}
        ref={levelsElement}
        style={inline ? undefined : { left: submenu.left, top: submenu.top }}
        aria-label={t("Reasoning")}
      >
        {thinkingLevels(model).map((level, index) => (
          <button
            type="button"
            className="picker-row"
            key={level}
            data-level={index}
            aria-pressed={isCurrent(model) && value?.thinkingLevel === level}
            disabled={!model.available}
            onClick={() => choose(submenu.row, level)}
          >
            <span className="picker-check">
              {isCurrent(model) && value?.thinkingLevel === level && <Check />}
            </span>
            {thinkingLevelLabel(level)}
          </button>
        ))}
      </fieldset>
    );
  }

  function renderRow(model: ModelInfo | null, row: number) {
    const hasSubmenu = thinkingLevels(model ?? undefined).length >= 2;
    return (
      <div key={model ? modelKey(model) : "default"}>
        <div className="model-slot" data-model-slot={row} data-active={submenu?.row === row}>
          <button
            type="button"
            className="picker-row"
            data-model-row={row}
            aria-pressed={isCurrent(model)}
            aria-disabled={model?.available === false}
            title={
              model
                ? `${model.provider}/${model.id}${model.available ? "" : ` · ${t("Unavailable")}`}`
                : undefined
            }
            onClick={() => choose(row)}
          >
            <span className="picker-check">{isCurrent(model) && <Check />}</span>
            <span className="truncate">{model?.name ?? t(emptyLabel ?? "Default")}</span>
          </button>
          {hasSubmenu && (
            <button
              type="button"
              className="model-level-toggle"
              aria-label={`${model?.name} · ${t("Reasoning")}`}
              aria-expanded={submenu?.row === row}
              data-picker-action
              disabled={model?.available === false}
              onClick={() => {
                if (submenu?.row === row) setSubmenu(undefined);
                else setMenu(row);
              }}
            >
              <ChevronRight />
            </button>
          )}
        </div>
        {submenu?.row === row && levelMenu(true)}
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        className="button picker-trigger"
        ref={trigger}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-haspopup="dialog"
        title={label}
        aria-label={field || error ? [field, label, error].filter(Boolean).join(" · ") : undefined}
        data-invalid={error ? true : undefined}
        aria-disabled={disabled}
        onClick={() => {
          if (disabled) return;
          clearTimeout(pending.current);
          setQuery("");
          setSubmenu(undefined);
          setOpen(!open);
        }}
      >
        <span className="truncate">{label}</span>
        <ChevronDown />
      </button>
      {open && (
        <div
          popover="manual"
          className="picker-surface picker-popover"
          ref={popover}
          id={id}
          role="dialog"
          aria-label={t("Choose model")}
          style={position}
          onKeyDown={keyDown}
          onPointerMove={pointerMove}
          onPointerLeave={() => {
            if (!submenu?.inline) {
              clearTimeout(pending.current);
              pending.current = setTimeout(() => setSubmenu(undefined), HOVER_GRACE);
            }
          }}
        >
          <div className="model-search">
            <Search aria-hidden="true" />
            <input
              ref={search}
              type="search"
              name="modelSearch"
              aria-label={t("Search models…")}
              placeholder={t("Search models…")}
              value={query}
              onChange={(event) => {
                clearTimeout(pending.current);
                setQuery(event.currentTarget.value);
                setSubmenu(undefined);
              }}
            />
          </div>
          <div
            className="picker-scroll scroll"
            onScroll={() => {
              if (submenu && !submenu.inline && requestedLevel.current === undefined)
                setSubmenu(undefined);
            }}
          >
            {rows[0] === null && renderRow(null, 0)}
            {(() => {
              let rowIndex = rows[0] === null ? 1 : 0;
              return groups.map(({ provider, models: group }) => (
                <div key={provider ?? "matches"}>
                  {provider && <div className="picker-group">{provider}</div>}
                  {group.map((model) => renderRow(model, rowIndex++))}
                </div>
              ));
            })()}
            {!groups.some((group) => group.models.length) && (
              <div className="picker-group">
                {t(query.trim() ? "No matching models" : "No model configured")}
              </div>
            )}
          </div>
          {note && <p className="picker-note">{t(note)}</p>}
          {manage && (
            <button
              type="button"
              className="picker-row picker-manage"
              data-picker-action
              onClick={() => {
                close(true);
                manage();
              }}
            >
              <Settings2 />
              {t("Manage providers…")}
            </button>
          )}
          {submenu?.bridge && (
            <div aria-hidden="true" className="picker-hover-bridge" style={submenu.bridge} />
          )}
          {levelMenu(false)}
        </div>
      )}
    </>
  );
}
