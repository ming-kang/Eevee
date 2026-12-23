import type { McpStateResponse } from "@eevee/protocol";
import { Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useQuery } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import { ErrorLine } from "../ui.tsx";
import { leaveForms } from "../unsaved-forms.tsx";
import { globalMcp, MCP_STATUS_LABELS, needsAttention } from "./client.ts";
import { McpConnection, McpImport } from "./connection.tsx";
import { McpServerPane } from "./server.tsx";

const CONNECTING_REFRESH_MS = 1500;

export function McpTab() {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const { data, error } = useQuery(globalMcp.getState, revision);
  const [latest, setLatest] = useState<McpStateResponse>();
  useEffect(() => {
    if (data) setLatest(data);
  }, [data]);
  const state = data ?? latest;
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const connecting = state?.status.some(({ status }) => status === "connecting");
  useEffect(() => {
    if (!connecting) return;
    const timer = setInterval(refresh, CONNECTING_REFRESH_MS);
    return () => clearInterval(timer);
  }, [connecting, refresh]);
  const [selection, setSelection] = useState<string | null>();
  const [mode, setMode] = useState<"form" | "json">("form");
  const names = state
    ? [...new Set([...Object.keys(state.servers), ...state.status.map(({ name }) => name)])]
    : [];
  const selected =
    selection === null ? undefined : (names.find((name) => name === selection) ?? names[0]);
  const select = (name: string | null) => {
    if (selection !== name) leaveForms(() => setSelection(name));
  };
  const added = (name: string) => {
    setSelection(name);
    refresh();
  };
  return (
    <div className="settings-split">
      <aside className="settings-split-list" aria-label={t("MCP")}>
        <button type="button" className="button" onClick={() => select(null)}>
          <Plus /> {t("New server")}
        </button>
        <div className="settings-list scroll">
          {names.map((name) => {
            const server = state?.status.find((item) => item.name === name);
            return (
              <button
                type="button"
                key={name}
                className="settings-list-row"
                aria-current={selected === name}
                onClick={() => select(name)}
              >
                <span className="settings-list-name">
                  <span className="status-dot" data-status={server?.status} />
                  <span className="truncate">{name}</span>
                  {!!server?.toolCount && (
                    <span
                      className="settings-list-count"
                      title={t("{count} tools", { count: server.toolCount })}
                    >
                      {server.toolCount}
                    </span>
                  )}
                </span>
                {server && (
                  <span
                    className={needsAttention(server.status) ? "settings-list-note" : "sr-only"}
                  >
                    {t(MCP_STATUS_LABELS[server.status])}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </aside>
      <div className="settings-split-detail scroll">
        <ErrorLine message={error} />
        {state &&
          (selected === undefined ? (
            <>
              <header className="settings-split-head">
                <fieldset className="segments" aria-label={t("New server")}>
                  {(["form", "json"] as const).map((item) => (
                    <button
                      key={item}
                      type="button"
                      className="tab"
                      aria-pressed={mode === item}
                      onClick={() => {
                        if (mode !== item) leaveForms(() => setMode(item));
                      }}
                    >
                      {t(item === "form" ? "Form" : "JSON")}
                    </button>
                  ))}
                </fieldset>
              </header>
              {mode === "form" ? (
                <McpConnection taken={names} saved={added} />
              ) : (
                <McpImport
                  taken={names}
                  saved={added}
                  refresh={() => {
                    setSelection(null);
                    refresh();
                  }}
                />
              )}
            </>
          ) : (
            <McpServerPane
              key={selected}
              name={selected}
              config={state.servers[selected]}
              server={state.status.find(({ name }) => name === selected)}
              refresh={refresh}
              removed={() => {
                setSelection(undefined);
                refresh();
              }}
            />
          ))}
      </div>
    </div>
  );
}
