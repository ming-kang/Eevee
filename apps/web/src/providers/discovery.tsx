import type { ImportProviderModelsRequest, ProbeProviderResponse } from "@eevee/protocol";
import { Search } from "lucide-react";
import { useState } from "react";
import { describeApiProblem, type Problem } from "../error-messages.ts";
import { useI18n } from "../i18n.tsx";
import { Empty, ErrorLine } from "../ui.tsx";

export type DiscoveredModels = ImportProviderModelsRequest["models"];

function importEntry({ exists: _exists, ...model }: ProbeProviderResponse["models"][number]) {
  return model;
}

export function discoveryProblem({ error }: ProbeProviderResponse): Problem {
  return error ? describeApiProblem(error) : { text: "Could not discover models." };
}

export function Discovery({
  result,
  selected,
  change,
}: {
  result: ProbeProviderResponse;
  selected: DiscoveredModels;
  change: (models: DiscoveredModels) => void;
}) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  if (!result.ok) return <ErrorLine message={discoveryProblem(result)} />;
  const query = search.trim().toLowerCase();
  const matches = result.models.filter(({ id, name }) =>
    `${id} ${name ?? ""}`.toLowerCase().includes(query),
  );
  const selectable = matches.filter(({ exists }) => !exists);
  const selectedIds = new Set(selected.map(({ id }) => id));
  const all = selectable.length > 0 && selectable.every(({ id }) => selectedIds.has(id));
  return (
    <div className="grid gap-2">
      <div className="provider-discovery-tools">
        <div className="settings-search">
          <Search />
          <input
            type="search"
            name="discoveredModelSearch"
            aria-label={t("Filter discovered models")}
            placeholder={t("Filter models")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <button
          type="button"
          className="button"
          disabled={!selectable.length}
          onClick={() => {
            const shown = new Set(selectable.map(({ id }) => id));
            change(
              all
                ? selected.filter(({ id }) => !shown.has(id))
                : [
                    ...selected,
                    ...selectable.filter(({ id }) => !selectedIds.has(id)).map(importEntry),
                  ],
            );
          }}
        >
          {t(all ? "Clear visible" : "Select visible")}
        </button>
      </div>
      {result.truncated && (
        <p className="text-xs text-muted">{t("Only part of the catalog was returned.")}</p>
      )}
      <div className="provider-discovery-list scroll">
        {matches.map((model) => (
          <label key={model.id} className="provider-discovery-row">
            <input
              type="checkbox"
              name={`discoverModel-${model.id}`}
              checked={model.exists || selectedIds.has(model.id)}
              disabled={model.exists}
              onChange={(event) =>
                change(
                  event.target.checked
                    ? [...selected, importEntry(model)]
                    : selected.filter(({ id }) => id !== model.id),
                )
              }
            />
            <span className="min-w-0 break-all">
              {model.name ?? model.id}
              {model.name && model.name !== model.id && (
                <code className="block text-xs text-muted">{model.id}</code>
              )}
            </span>
            {model.exists && <span className="status">{t("Added")}</span>}
          </label>
        ))}
        {!matches.length && <Empty>{t("No matching models")}</Empty>}
      </div>
    </div>
  );
}
