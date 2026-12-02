import {
  CheckIcon,
  ExpandMoreIcon,
  SearchIcon,
  StarIcon,
} from "@earendil-works/elanor-icons-react";
import type { ModelChoice, ModelInfo, ThinkingLevel } from "@eevee/protocol";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { formatTokens } from "../lib/format.ts";
import { useI18n } from "../lib/i18n.ts";
import {
  findModelInfo,
  groupModelsByProvider,
  hasSelectableThinkingLevels,
  modelInfoKey,
  readPinnedModelKeys,
  resolvePinnedModels,
  resolveSelectedThinkingLevel,
  sameModelChoice,
  selectModelWithThinking,
  stepThinkingFocusIndex,
  switchModelChoice,
  thinkingLevelLocaleKey,
  thinkingLevelsOfModel,
  togglePinnedKey,
  writePinnedModelKeys,
} from "../lib/model-choice.ts";
import { useFloatingPopover } from "../lib/useFloatingPopover.ts";
import { EvTooltip } from "./EvTooltip.tsx";
import { ProviderIcon } from "./ProviderIcon.tsx";

export type ModelChoiceMenuProps = {
  readonly value: ModelChoice | undefined;
  readonly models: readonly ModelInfo[];
  readonly placeholder: string;
  readonly clearLabel?: string;
  readonly placement?: "up" | "down";
  readonly align?: "start" | "end";
  readonly variant?: "inline" | "field";
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly ariaLabel?: string;
  readonly onOpen?: () => void;
  readonly onChange: (next: ModelChoice | undefined) => void;
};

type MenuRow =
  | { readonly kind: "clear"; readonly key: string; readonly index: number }
  | {
      readonly kind: "model";
      readonly key: string;
      readonly index: number;
      readonly model: ModelInfo;
      readonly header?:
        | { readonly kind: "pinned" }
        | { readonly kind: "provider"; readonly provider: string };
    };

const POPOVER_DESIRED_WIDTH = 360;
const POPOVER_MAX_WIDTH = 440;
const POPOVER_ESTIMATED_HEIGHT = 260;

export function ModelChoiceMenu({
  value,
  models,
  placeholder,
  clearLabel,
  placement = "down",
  align = "start",
  variant = "field",
  disabled = false,
  busy = false,
  ariaLabel,
  onOpen,
  onChange,
}: ModelChoiceMenuProps) {
  const { t } = useI18n();
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const shouldScrollActiveRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [thinkingFocusIndex, setThinkingFocusIndex] = useState<number | null>(null);
  const [pinnedKeys, setPinnedKeys] = useState<string[]>(() => readPinnedModelKeys());

  const currentInfo = useMemo(() => findModelInfo(models, value), [models, value]);
  const groups = useMemo(() => groupModelsByProvider(models, query), [models, query]);
  const pinnedModels = useMemo(() => resolvePinnedModels(pinnedKeys, models), [pinnedKeys, models]);

  const flatRows = useMemo<MenuRow[]>(() => {
    const out: MenuRow[] = [];
    const trimmed = query.trim();
    if (clearLabel !== undefined && trimmed === "") {
      out.push({ kind: "clear", key: "__clear__", index: out.length });
    }
    if (trimmed === "" && pinnedModels.length > 0) {
      pinnedModels.forEach((model, idx) => {
        out.push({
          kind: "model",
          key: `pin:${modelInfoKey(model)}`,
          index: out.length,
          model,
          ...(idx === 0 ? { header: { kind: "pinned" as const } } : {}),
        });
      });
    }
    for (const [provider, list] of groups) {
      list.forEach((model, idx) => {
        out.push({
          kind: "model",
          key: `grp:${modelInfoKey(model)}`,
          index: out.length,
          model,
          ...(idx === 0 ? { header: { kind: "provider" as const, provider } } : {}),
        });
      });
    }
    return out;
  }, [clearLabel, query, pinnedModels, groups]);

  const safeActiveIndex = flatRows.length === 0 ? 0 : Math.min(activeIndex, flatRows.length - 1);
  const activeRow = flatRows[safeActiveIndex];
  const activeModel = activeRow?.kind === "model" ? activeRow.model : undefined;
  const activeThinkingLevels = useMemo(
    () => (hasSelectableThinkingLevels(activeModel) ? thinkingLevelsOfModel(activeModel) : []),
    [activeModel],
  );
  const selectedThinkingLevel = useMemo(
    () => resolveSelectedThinkingLevel(activeModel, value, activeThinkingLevels),
    [activeModel, value, activeThinkingLevels],
  );

  const resetMenuState = useCallback(() => {
    setOpen(false);
    setQuery("");
    setThinkingFocusIndex(null);
  }, []);

  const { position, popoverStyle, restoreTriggerFocus } = useFloatingPopover({
    id: `model-choice-menu:${menuId}`,
    open,
    onClose: resetMenuState,
    triggerRef,
    popoverRef,
    rootRef,
    placement,
    align,
    desiredWidth: POPOVER_DESIRED_WIDTH,
    maxWidth: POPOVER_MAX_WIDTH,
    estimatedHeight: POPOVER_ESTIMATED_HEIGHT,
  });

  const closeMenu = useCallback(
    (restoreFocus = false) => {
      resetMenuState();
      if (restoreFocus) restoreTriggerFocus();
    },
    [resetMenuState, restoreTriggerFocus],
  );

  const flatRowsRef = useRef(flatRows);
  flatRowsRef.current = flatRows;
  const valueRef = useRef(value);
  valueRef.current = value;

  const isPositioned = position !== undefined;

  useEffect(() => {
    if (!open || !isPositioned) return;
    window.requestAnimationFrame(() => searchRef.current?.focus());
  }, [open, isPositioned]);

  useEffect(() => {
    if (!open) return;
    const initial = flatRowsRef.current.findIndex((row) =>
      row.kind === "clear"
        ? valueRef.current === undefined
        : sameModelChoice(row.model, valueRef.current),
    );
    shouldScrollActiveRef.current = true;
    setActiveIndex(Math.max(0, initial));
    setThinkingFocusIndex(null);
  }, [open]);

  useEffect(() => {
    void query;
    shouldScrollActiveRef.current = true;
    setActiveIndex(0);
    setThinkingFocusIndex(null);
  }, [query]);

  useLayoutEffect(() => {
    if (!open || !position) return;
    if (shouldScrollActiveRef.current) {
      shouldScrollActiveRef.current = false;
      rowRefs.current[safeActiveIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [open, position, safeActiveIndex]);

  const handleToggleOpen = () => {
    if (disabled) return;
    if (open) {
      closeMenu(false);
    } else {
      onOpen?.();
      setOpen(true);
    }
  };

  const handlePickModel = (model: ModelInfo) => {
    onChange(switchModelChoice(value, model));
    closeMenu(true);
  };

  const handleClear = () => {
    onChange(undefined);
    closeMenu(true);
  };

  const handlePickModelThinking = (model: ModelInfo, level: ThinkingLevel) => {
    onChange(selectModelWithThinking(model, level));
    closeMenu(true);
  };

  const handleTogglePin = (model: ModelInfo) => {
    const next = togglePinnedKey(pinnedKeys, modelInfoKey(model));
    setPinnedKeys(next);
    writePinnedModelKeys(next);
  };

  const activateRow = useCallback((idx: number) => {
    setActiveIndex(idx);
    setThinkingFocusIndex(null);
  }, []);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;

    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (thinkingFocusIndex === null) {
        const input = event.currentTarget;
        if (
          input.selectionStart !== null &&
          input.selectionEnd !== null &&
          (input.selectionStart !== input.value.length || input.selectionEnd !== input.value.length)
        ) {
          return;
        }
      }
      const nextFocus = stepThinkingFocusIndex(
        thinkingFocusIndex,
        event.key,
        activeThinkingLevels,
        selectedThinkingLevel,
      );
      if (nextFocus !== undefined) {
        event.preventDefault();
        setThinkingFocusIndex(nextFocus);
        return;
      }
    }

    if (thinkingFocusIndex !== null && activeModel && activeThinkingLevels.length > 0) {
      if (event.key === "Enter" || event.key === " ") {
        const chosen = activeThinkingLevels[thinkingFocusIndex];
        if (!chosen) return;
        event.preventDefault();
        handlePickModelThinking(activeModel, chosen);
        return;
      }
    }

    if (event.key === "ArrowDown") {
      if (flatRows.length === 0) return;
      event.preventDefault();
      shouldScrollActiveRef.current = true;
      activateRow((safeActiveIndex + 1) % flatRows.length);
    } else if (event.key === "ArrowUp") {
      if (flatRows.length === 0) return;
      event.preventDefault();
      shouldScrollActiveRef.current = true;
      activateRow((safeActiveIndex - 1 + flatRows.length) % flatRows.length);
    } else if (event.key === "Enter") {
      const target = flatRows[safeActiveIndex];
      if (!target) return;
      event.preventDefault();
      if (target.kind === "clear") handleClear();
      else handlePickModel(target.model);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    }
  };

  const displayName = value
    ? (currentInfo?.name ?? `${value.provider}/${value.modelId}`)
    : placeholder;
  const displayThinking =
    value?.thinkingLevel !== undefined &&
    (currentInfo === undefined || hasSelectableThinkingLevels(currentInfo))
      ? t(thinkingLevelLocaleKey(value.thinkingLevel))
      : undefined;
  const isUnavailable = value !== undefined && models.length > 0 && currentInfo === undefined;

  rowRefs.current.length = flatRows.length;

  const popoverNode =
    open && position ? (
      <div
        ref={popoverRef}
        id={menuId}
        className={`ev-model-menu-popover placement-${position.placement}`}
        style={popoverStyle}
        role="dialog"
        aria-label={ariaLabel ?? t("modelMenu.ariaLabel")}
      >
        <div className="ev-model-menu-search">
          <SearchIcon width={15} height={15} />
          <input
            ref={searchRef}
            type="search"
            className="ev-raw-input"
            value={query}
            placeholder={t("modelMenu.searchPlaceholder")}
            aria-label={t("modelMenu.searchPlaceholder")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
        </div>

        <div className="ev-model-menu-list" role="listbox" aria-label={t("modelMenu.model")}>
          {flatRows.map((row) => {
            if (row.kind === "clear") {
              const selected = value === undefined;
              return (
                <div
                  key={row.key}
                  ref={(el) => {
                    rowRefs.current[row.index] = el;
                  }}
                  role="option"
                  tabIndex={-1}
                  aria-selected={selected}
                  className={`ev-model-menu-row${row.index === safeActiveIndex ? " active" : ""}${selected ? " selected" : ""}`}
                  onMouseEnter={() => activateRow(row.index)}
                  onClick={handleClear}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      handleClear();
                    }
                  }}
                >
                  <span className="ev-truncate ev-model-menu-name">{clearLabel}</span>
                  <span className="ev-model-menu-check" aria-hidden="true">
                    {selected && <CheckIcon width={15} height={15} />}
                  </span>
                </div>
              );
            }

            const { model, index } = row;
            const selected = sameModelChoice(model, value);
            const pinned = pinnedKeys.includes(modelInfoKey(model));
            const isActive = index === safeActiveIndex;

            return (
              <div key={row.key}>
                {row.header?.kind === "pinned" && (
                  <div className="ev-model-menu-group">{t("modelMenu.pinned")}</div>
                )}
                {row.header?.kind === "provider" && (
                  <div className="ev-model-menu-group">
                    <ProviderIcon provider={row.header.provider} size={12} />
                    <span>{row.header.provider}</span>
                  </div>
                )}
                <div
                  ref={(el) => {
                    rowRefs.current[index] = el;
                  }}
                  role="option"
                  tabIndex={-1}
                  aria-selected={selected}
                  className={`ev-model-menu-row${isActive ? " active" : ""}${selected ? " selected" : ""}`}
                  onMouseEnter={() => activateRow(index)}
                  onClick={() => handlePickModel(model)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      handlePickModel(model);
                    }
                  }}
                >
                  <span className="ev-truncate ev-model-menu-name">{model.name}</span>
                  <span className="ev-model-menu-meta ev-num">
                    {formatTokens(model.contextWindow)}
                  </span>
                  <EvTooltip
                    content={pinned ? t("modelMenu.unpin") : t("modelMenu.pin")}
                    side="top"
                  >
                    <button
                      type="button"
                      className={`ev-model-pin-btn${pinned ? " pinned" : ""}`}
                      aria-label={pinned ? t("modelMenu.unpin") : t("modelMenu.pin")}
                      tabIndex={-1}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleTogglePin(model);
                      }}
                    >
                      <StarIcon width={14} height={14} />
                    </button>
                  </EvTooltip>
                  <span className="ev-model-menu-check" aria-hidden="true">
                    {selected && <CheckIcon width={15} height={15} />}
                  </span>
                </div>
              </div>
            );
          })}

          {flatRows.length === 0 && (
            <div className="ev-model-menu-empty">{t("modelMenu.empty")}</div>
          )}
        </div>

        {activeModel && activeThinkingLevels.length > 0 && (
          <div className="ev-model-thinking-footer">
            <span className="ev-model-thinking-label">{t("modelMenu.thinking")}</span>
            <div
              className="ev-model-thinking-pills"
              role="menu"
              aria-label={t("modelMenu.thinking")}
            >
              {activeThinkingLevels.map((level, pillIdx) => {
                const selected = selectedThinkingLevel === level;
                const focused = thinkingFocusIndex === pillIdx;
                return (
                  <button
                    key={level}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={`ev-model-thinking-pill ev-mono${focused ? " active" : ""}${selected ? " selected" : ""}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setThinkingFocusIndex(pillIdx)}
                    onMouseLeave={() => setThinkingFocusIndex(null)}
                    onClick={() => handlePickModelThinking(activeModel, level)}
                  >
                    {t(thinkingLevelLocaleKey(level))}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    ) : null;

  return (
    <div ref={rootRef} className={`ev-model-menu-root ${variant}`}>
      <EvTooltip content={value ? `${value.provider}/${value.modelId}` : placeholder} side="top">
        <button
          ref={triggerRef}
          type="button"
          className={`ev-model-menu-trigger ${variant}${value === undefined ? " placeholder" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-label={ariaLabel ?? t("modelMenu.ariaLabel")}
          disabled={disabled || busy}
          onClick={handleToggleOpen}
        >
          {value && (
            <ProviderIcon provider={value.provider} size={variant === "inline" ? 16 : 15} />
          )}
          <span className="ev-truncate">{displayName}</span>
          {displayThinking && (
            <>
              <span className="ev-model-menu-sep" aria-hidden="true">
                ·
              </span>
              <span className="ev-model-menu-thinking-tag ev-mono">{displayThinking}</span>
            </>
          )}
          {isUnavailable && (
            <span className="eevee-badge" data-tone="warning">
              {t("modelMenu.unavailable")}
            </span>
          )}
          <ExpandMoreIcon width={15} height={15} className="ev-model-menu-caret" />
        </button>
      </EvTooltip>

      {popoverNode &&
        (typeof document === "undefined" ? popoverNode : createPortal(popoverNode, document.body))}
    </div>
  );
}
