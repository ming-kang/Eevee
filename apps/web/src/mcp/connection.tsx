import {
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  parseWithSchema,
} from "@eevee/protocol";
import { Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useI18n } from "../i18n.tsx";
import { HeadersEditor } from "../providers/fields.tsx";
import { SettingsForm } from "../settings-form.tsx";
import { globalMcp } from "./client.ts";
import {
  type McpFormState,
  mcpConfigFromForm,
  mcpFormFromConfig,
  parseMcpServersJson,
} from "./form.ts";

export function McpConnection({
  name: savedName,
  config,
  saved,
}: {
  name?: string;
  config?: McpServerEntryInput;
  saved: (name: string) => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(savedName ?? "");
  const [form, setForm] = useState<McpFormState>(() => mcpFormFromConfig(config));
  const nextEnvId = useRef(form.envRows.reduce((max, row) => Math.max(max, row.id + 1), 0));
  const update = (patch: Partial<McpFormState>) => setForm((current) => ({ ...current, ...patch }));
  return (
    <SettingsForm
      label="Save server"
      values={form}
      save={async () => {
        const id = name.trim();
        if (!id) throw new Error(t("Server name is required."));
        const built = mcpConfigFromForm({ ...form, rest: mcpFormFromConfig(config).rest }, t);
        let parsed: McpServerEntryInput;
        try {
          parsed = parseWithSchema(McpServerEntryInputSchema, built, "MCP configuration");
        } catch (cause) {
          throw new Error(t("Invalid MCP server configuration."), { cause });
        }
        await globalMcp.upsertServer(id, { config: parsed });
        saved(id);
      }}
    >
      {savedName === undefined && (
        <label>
          {t("Server name")}
          <input
            name="mcpServerName"
            required
            spellCheck={false}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
      )}
      <fieldset className="segments w-fit" aria-label={t("Transport")}>
        {(["stdio", "http"] as const).map((transport) => (
          <button
            key={transport}
            type="button"
            className="tab"
            aria-pressed={form.transport === transport}
            onClick={() => update({ transport })}
          >
            {t(transport === "http" ? "HTTP" : "stdio")}
          </button>
        ))}
      </fieldset>
      {form.transport === "stdio" ? (
        <>
          <label>
            {t("Command")}
            <input
              name="mcpCommand"
              className="font-mono"
              spellCheck={false}
              value={form.commandLine}
              onChange={(event) => update({ commandLine: event.target.value })}
              required
            />
          </label>
          <label>
            {t("Working directory")}
            <input
              name="mcpCwd"
              className="font-mono"
              spellCheck={false}
              value={form.cwd}
              onChange={(event) => update({ cwd: event.target.value })}
            />
          </label>
          <div className="grid gap-2">
            <span className="font-medium">{t("Environment variables")}</span>
            {form.envRows.map((row, index) => (
              <div key={row.id} className="flex items-center gap-2">
                <input
                  name={`mcpEnvName-${row.id}`}
                  aria-label={t("Variable name {count}", { count: index + 1 })}
                  placeholder={t("Name")}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                  value={row.name}
                  onChange={(event) =>
                    update({
                      envRows: form.envRows.map((item) =>
                        item.id === row.id ? { ...item, name: event.target.value } : item,
                      ),
                    })
                  }
                />
                <input
                  name={`mcpEnvValue-${row.id}`}
                  aria-label={t("Variable value {count}", { count: index + 1 })}
                  placeholder={t("Value")}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                  value={row.value}
                  onChange={(event) =>
                    update({
                      envRows: form.envRows.map((item) =>
                        item.id === row.id ? { ...item, value: event.target.value } : item,
                      ),
                    })
                  }
                />
                <button
                  type="button"
                  className="icon"
                  aria-label={t("Remove variable {count}", { count: index + 1 })}
                  onClick={() =>
                    update({ envRows: form.envRows.filter((item) => item.id !== row.id) })
                  }
                >
                  <Trash2 />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="button justify-self-start"
              onClick={() => {
                const id = nextEnvId.current++;
                update({ envRows: [...form.envRows, { id, name: "", value: "" }] });
              }}
            >
              <Plus /> {t("Add variable")}
            </button>
          </div>
        </>
      ) : (
        <>
          <label>
            {t("Server URL")}
            <input
              type="url"
              name="mcpUrl"
              className="font-mono"
              spellCheck={false}
              value={form.url}
              onChange={(event) => update({ url: event.target.value })}
              required
            />
          </label>
          <div className="grid gap-2">
            <span className="font-medium">{t("Headers")}</span>
            <HeadersEditor rows={[...form.headers]} change={(headers) => update({ headers })} />
          </div>
        </>
      )}
      <label>
        {t("Description")}
        <input
          name="mcpDescription"
          value={form.description}
          onChange={(event) => update({ description: event.target.value })}
        />
      </label>
    </SettingsForm>
  );
}

export function McpImport({ saved }: { saved: (name: string) => void }) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  return (
    <SettingsForm
      label="Add servers"
      values={text}
      save={async () => {
        const servers = Object.entries(parseMcpServersJson(text, t)).map(
          ([name, config]) =>
            [name, parseWithSchema(McpServerEntryInputSchema, config, name)] as const,
        );
        for (const [name, config] of servers) await globalMcp.upsertServer(name, { config });
        const [first] = servers;
        if (first) saved(first[0]);
      }}
    >
      <textarea
        name="mcpJson"
        className="font-mono"
        rows={12}
        spellCheck={false}
        aria-label={t("JSON")}
        placeholder={'{ "mcpServers": { … } }'}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
    </SettingsForm>
  );
}
