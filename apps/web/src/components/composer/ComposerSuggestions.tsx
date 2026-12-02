import {
  AutoAwesomeIcon,
  ConfirmationNumberIcon,
  DescriptionIcon,
} from "@earendil-works/elanor-icons-react";
import { Composer } from "@earendil-works/elanor-react";
import type { TicketView } from "@eevee/protocol";
import { Fragment, type ReactNode, useCallback, useMemo } from "react";
import {
  chipForItem,
  compactMiddlePath,
  fileIconTone,
  highlightMatchSegments,
  SUGGESTION_TRIGGERS,
  type SuggestionItem,
} from "../../lib/composer-suggestions.ts";
import { isInsideCode, type MessageChip, type MessageValue } from "../../lib/composer-value.ts";
import { useI18n } from "../../lib/i18n.ts";
import { type SuggestionState, useSuggestionResults } from "./useSuggestionResults.ts";

function HighlightText({ text, query }: { readonly text: string; readonly query: string }) {
  const segments = highlightMatchSegments(text, query);
  if (segments.length === 1 && !segments[0]?.match) return text;
  return (
    <>
      {segments.map((seg) =>
        seg.match ? (
          <mark key={seg.start} className="ev-suggest-hl">
            {seg.text}
          </mark>
        ) : (
          <Fragment key={seg.start}>{seg.text}</Fragment>
        ),
      )}
    </>
  );
}

function SuggestionContent({
  item,
  query,
}: {
  readonly item: SuggestionItem;
  readonly query: string;
}) {
  const { t } = useI18n();
  switch (item.kind) {
    case "command":
      return (
        <div className="ev-suggest-row">
          <span className="ev-mono ev-suggest-name">
            /<HighlightText text={item.name} query={query} />
          </span>
          <span className="ev-suggest-meta ev-truncate">{t("chat.action.compact")}</span>
        </div>
      );
    case "skill": {
      const { skill } = item;
      return (
        <div className="ev-suggest-stack">
          <div className="ev-suggest-row">
            <AutoAwesomeIcon width={14} height={14} className="ev-suggest-item-icon" />
            <span className="ev-mono ev-suggest-name ev-truncate">
              /skill:
              <HighlightText text={skill.name} query={query} />
            </span>
            <span className="ev-suggest-badges ev-push-end">
              {skill.effectiveMode === "user" && (
                <span className="eevee-badge" data-tone="warning">
                  {t("composer.skill.userOnly")}
                </span>
              )}
              <span
                className="eevee-badge"
                data-tone={skill.source === "workspace" ? "info" : undefined}
              >
                {skill.source === "workspace"
                  ? t("composer.skill.workspace")
                  : t("composer.skill.global")}
              </span>
            </span>
          </div>
          {skill.description && (
            <div className="ev-suggest-sub ev-truncate">{skill.description}</div>
          )}
        </div>
      );
    }
    case "file": {
      const compactDir = item.file.dir ? compactMiddlePath(item.file.dir) : "";
      return (
        <div className="ev-suggest-row">
          <DescriptionIcon
            width={14}
            height={14}
            className="ev-suggest-file-icon"
            data-tone={fileIconTone(item.file.name)}
          />
          <span className="ev-mono ev-suggest-name ev-truncate">
            <HighlightText text={item.file.name} query={query} />
          </span>
          {compactDir && (
            <span className="ev-mono ev-suggest-path ev-truncate">
              <HighlightText text={compactDir} query={query} />
            </span>
          )}
        </div>
      );
    }
    case "ticket":
      return (
        <div className="ev-suggest-row">
          <ConfirmationNumberIcon width={14} height={14} className="ev-suggest-item-icon" />
          <span className="ev-suggest-ticket-title ev-truncate">
            <HighlightText text={item.ticket.title} query={query} />
          </span>
          <span className="ev-mono ev-suggest-path">
            @<HighlightText text={item.ticket.id} query={query} />
          </span>
        </div>
      );
  }
}

function emptyMessage(state: SuggestionState, t: ReturnType<typeof useI18n>["t"]): ReactNode {
  const { target } = state;
  if (!target) return null;
  if (target.kind === "mention") {
    return state.loading ? t("composer.mention.loading") : t("composer.mention.empty");
  }
  if (state.loading) return t("composer.skill.loading");
  if (state.error) return <span className="ev-inline-error">{state.error}</span>;
  return target.explicit ? t("composer.skill.empty") : null;
}

export function ComposerSuggestions({
  projectId,
  tickets,
}: {
  readonly projectId: string | undefined;
  readonly tickets: readonly TicketView[] | undefined;
}) {
  const { t } = useI18n();
  const { insert } = Composer.useActions<MessageChip>();
  const match = Composer.useSuggestionMatch(SUGGESTION_TRIGGERS);
  const selectInsideCode = useCallback(
    (value: MessageValue) => (match !== null ? isInsideCode(value, match.range) : false),
    [match],
  );
  const insideCode = Composer.useValue(selectInsideCode);
  const activeMatch = match && !insideCode ? match : null;
  const state = useSuggestionResults(projectId, tickets, activeMatch);
  const empty = emptyMessage(state, t);
  const query = state.target?.query ?? "";

  const showMentionGroups = useMemo(() => {
    const items = state.results?.items;
    if (!items || items.length === 0) return false;
    let hasFile = false;
    let hasTicket = false;
    for (const item of items) {
      if (item.kind === "file") hasFile = true;
      else if (item.kind === "ticket") hasTicket = true;
      if (hasFile && hasTicket) return true;
    }
    return false;
  }, [state.results]);

  return (
    <Composer.Suggestions
      match={activeMatch}
      results={state.results}
      onItemPick={(item, picked, { event }) => {
        if (item.kind === "command") {
          insert(`/${item.name}`, { at: picked.range, reason: "item-press", event, space: true });
          return;
        }
        insert(chipForItem(item), { at: picked.range, reason: "item-press", event, space: true });
      }}
      onOpenChange={(open) => {
        if (!open) state.cancel();
      }}
    >
      <Composer.SuggestionStatus>
        {({ count, loading }) =>
          loading
            ? t("composer.suggest.loading")
            : count === 0
              ? t("composer.suggest.none")
              : t("composer.suggest.count", { count })
        }
      </Composer.SuggestionStatus>
      <Composer.SuggestionPortal>
        <Composer.SuggestionPositioner>
          <Composer.SuggestionPopup className="ev-suggest-popup">
            <Composer.SuggestionList
              className="ev-suggest-list"
              aria-label={
                state.target?.kind === "skill"
                  ? t("composer.skill.title")
                  : t("composer.mention.title")
              }
            >
              {state.results?.items.map((item, index, list) => {
                const prev = index > 0 ? list[index - 1] : undefined;
                const groupLabel =
                  showMentionGroups && (prev === undefined || prev.kind !== item.kind)
                    ? item.kind === "file"
                      ? t("composer.mention.group.files")
                      : item.kind === "ticket"
                        ? t("composer.mention.group.tickets")
                        : null
                    : null;

                return (
                  <Fragment key={item.key}>
                    {groupLabel && (
                      <div
                        className="ev-suggest-group-label"
                        data-divided={index > 0 || undefined}
                        role="presentation"
                      >
                        {groupLabel}
                      </div>
                    )}
                    <Composer.SuggestionItem index={index} className="ev-suggest-item">
                      <SuggestionContent item={item} query={query} />
                    </Composer.SuggestionItem>
                  </Fragment>
                );
              })}
            </Composer.SuggestionList>
            {empty !== null && (
              <Composer.SuggestionEmpty className="ev-skill-ac-empty">
                {empty}
              </Composer.SuggestionEmpty>
            )}
          </Composer.SuggestionPopup>
        </Composer.SuggestionPositioner>
      </Composer.SuggestionPortal>
    </Composer.Suggestions>
  );
}
