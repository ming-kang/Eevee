import { ChevronRight, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { getRoute, navigate, useRoute } from "../router-store.ts";
import { useShared } from "../store/shared.ts";
import { Button, EmptyState, ErrorBanner, IconButton, Spinner } from "../ui/index.ts";
import { ConnectionDialog, useConnectionDrafts } from "./ConnectionDialog.tsx";
import { useLabels } from "./labels.ts";
import { mcpState } from "./mcp-state.ts";
import { serverConfig, serverNames } from "./policies.ts";
import { ServerDetails } from "./ServerDetails.tsx";

export function McpPanel({ inProject }: { inProject: boolean }) {
  const t = useLabels();
  const route = useRoute();
  const { data, error, loading, streamError, writing } = useShared(mcpState);
  const drafts = useConnectionDrafts();
  const [editing, setEditing] = useState<string>();
  const names = data ? serverNames(data) : [];
  const rows = [...new Set([...names, ...[...drafts].filter(Boolean)])];
  const statuses = new Map(data?.status.map((item) => [item.name, item]));
  const busy = loading || writing;
  return (
    <>
      <div className="ext-heading">
        <h2 className="st-heading">{t.servers}</h2>
        <IconButton aria-label={t.refresh} disabled={busy} onClick={mcpState.refresh}>
          <RefreshCw size={15} />
        </IconButton>
        <Button variant="outline" disabled={!data || busy} onClick={() => setEditing("")}>
          <Plus size={15} />
          {t.add}
          {drafts.has("") && <span className="st-warning"> · {t.unsaved}</span>}
        </Button>
      </div>
      <p className="st-note">{inProject ? t.inProject : t.scope}</p>
      {error != null && <ErrorBanner error={error} onRetry={mcpState.refresh} />}
      {streamError != null && (
        <ErrorBanner title={t.liveError} error={streamError} onRetry={mcpState.refresh} />
      )}
      {!data && loading && <Spinner />}
      {data && !rows.length && <EmptyState title={t.noServers} />}
      {data && !!route.q && !rows.includes(route.q) && !loading && (
        <p className="st-note">{t.missing}</p>
      )}
      {data &&
        rows.map((name) => {
          const config = serverConfig(data, name);
          const server = statuses.get(name);
          const expanded = route.q === name;
          const state = server?.status ?? (config?.enabled === false ? "disabled" : "idle");
          const transport = server?.transport ?? (config && ("url" in config ? "http" : "stdio"));
          const draft = drafts.has(name);
          return (
            <section className="ext-server" key={name}>
              <button
                type="button"
                className="ext-summary"
                aria-expanded={expanded}
                title={name}
                onClick={() => navigate({ ...route, q: expanded ? undefined : name })}
              >
                <ChevronRight size={15} aria-hidden="true" />
                <span className="st-label">{name}</span>
                {draft && <span className="st-warning">{t.unsaved}</span>}
                {transport && (
                  <span className="ext-transport">{transport === "http" ? "HTTP" : "stdio"}</span>
                )}
                {!!server?.toolCount && (
                  <span className="ext-count">
                    {t.tools} {server.toolCount}
                  </span>
                )}
                <span data-state={state}>{server || config ? t.status[state] : t.missing}</span>
              </button>
              {expanded && (
                <ServerDetails
                  name={name}
                  config={config}
                  server={server}
                  draft={draft}
                  busy={busy}
                  edit={() => setEditing(name)}
                  removed={() => {
                    if (getRoute() === route)
                      navigate({ ...route, q: undefined }, { replace: true });
                  }}
                />
              )}
            </section>
          );
        })}
      {editing !== undefined && data && (
        <ConnectionDialog
          name={editing || undefined}
          config={serverConfig(data, editing)}
          names={names}
          onClose={() => setEditing(undefined)}
        />
      )}
    </>
  );
}
