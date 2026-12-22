import {
  Check,
  Download,
  Ellipsis,
  type LucideIcon,
  Maximize2,
  Minimize2,
  Route,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useLayoutEffect } from "react";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { usePickerPopover } from "./picker-popover.ts";
import { nextSelectIndex } from "./select-core.ts";
import { useCopyFeedback } from "./ui.tsx";

export type DocumentTool = {
  readonly label: LocaleKey;
  readonly icon: LucideIcon;
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly run: () => void;
};

export type DocumentPlacement = {
  readonly expanded: boolean;
  readonly toggleExpanded?: () => void;
};

export function PlacementButton({ expanded, toggleExpanded }: DocumentPlacement) {
  const { t } = useI18n();
  if (!toggleExpanded) return null;
  const label = t(expanded ? "Dock to right" : "Expand to center");
  return (
    <button
      type="button"
      className="icon"
      aria-label={label}
      title={label}
      onClick={toggleExpanded}
    >
      {expanded ? <Minimize2 /> : <Maximize2 />}
    </button>
  );
}

export function DocumentToolbar({
  name,
  location,
  fullPath,
  downloadUrl,
  status,
  tools,
  placement,
  children,
}: {
  name: string;
  location: string;
  fullPath: string;
  downloadUrl: string;
  status?: ReactNode;
  tools: readonly DocumentTool[];
  placement: DocumentPlacement;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <header className="panel-tools document-toolbar">
      <div className="document-title" title={fullPath}>
        <h2 className="truncate" dir="auto">
          {name}
        </h2>
        <span className="document-location truncate">
          <bdi dir="ltr">{location}</bdi>
        </span>
      </div>
      {status}
      {children}
      <div className="document-tools">
        {tools.map(({ label, icon: Icon, pressed, disabled, busy, run }) => (
          <button
            key={label}
            type="button"
            className="icon"
            aria-label={t(label)}
            title={t(label)}
            aria-pressed={pressed}
            aria-busy={busy}
            disabled={disabled || busy}
            onClick={run}
          >
            <Icon className={busy ? "motion-safe:animate-spin" : undefined} />
          </button>
        ))}
      </div>
      <PlacementButton {...placement} />
      <DocumentMenu name={name} fullPath={fullPath} downloadUrl={downloadUrl} tools={tools} />
    </header>
  );
}

function DocumentMenu({
  name,
  fullPath,
  downloadUrl,
  tools,
}: {
  name: string;
  fullPath: string;
  downloadUrl: string;
  tools: readonly DocumentTool[];
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover(
    "down",
    264,
    180,
    "end",
  );
  const { copy } = useCopyFeedback("Path copied");
  const items = () =>
    Array.from(
      popover.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [],
    ).filter((item) => item.getClientRects().length > 0);
  useLayoutEffect(() => {
    if (open) popover.current?.querySelector<HTMLElement>("[data-copy-path]")?.focus();
  }, [open, popover]);
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!(event.target instanceof HTMLElement)) return;
    const rows = items();
    const next = nextSelectIndex(event.key, rows.indexOf(event.target), rows.length);
    if (next === undefined) return;
    event.preventDefault();
    rows[next]?.focus();
  }
  return (
    <>
      <button
        type="button"
        className="icon"
        ref={trigger}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("More actions")}
        title={t("More actions")}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis />
      </button>
      {open && (
        <div
          popover="manual"
          className="picker-surface picker-popover document-menu"
          ref={popover}
          style={position}
          role="menu"
          aria-label={t("More actions")}
          onKeyDown={onKeyDown}
        >
          <p className="document-menu-path">{fullPath}</p>
          <button
            type="button"
            className="picker-row"
            role="menuitem"
            data-copy-path
            onClick={() => {
              close(true);
              void copy(fullPath);
            }}
          >
            <Route />
            {t("Copy path")}
          </button>
          <a
            className="picker-row"
            role="menuitem"
            href={downloadUrl}
            download={name}
            onClick={() => close(true)}
          >
            <Download />
            {t("Download file")}
          </a>
          {tools.length > 0 && (
            <fieldset className="document-menu-tools">
              {tools.map(({ label, icon: Icon, pressed, disabled, busy, run }) => (
                <button
                  key={label}
                  type="button"
                  className="picker-row"
                  {...(pressed === undefined
                    ? { role: "menuitem" }
                    : { role: "menuitemcheckbox", "aria-checked": pressed })}
                  disabled={disabled || busy}
                  onClick={() => {
                    close(true);
                    run();
                  }}
                >
                  <Icon />
                  <span className="grow">{t(label)}</span>
                  {pressed && <Check />}
                </button>
              ))}
            </fieldset>
          )}
        </div>
      )}
    </>
  );
}
