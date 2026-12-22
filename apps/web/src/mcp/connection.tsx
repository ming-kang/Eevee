import {
  formatValidationErrors,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  validateWithSchema,
} from "@eevee/protocol";
import { useState } from "react";
import { EnvEditor } from "../env-editor.tsx";
import { ProblemError, problemText, toProblem } from "../error-messages.ts";
import { FieldErrors, type FieldsByCode } from "../form-errors.ts";
import { FieldError, useFormAction } from "../form-fields.tsx";
import { useI18n } from "../i18n.tsx";
import { HeadersEditor } from "../providers/fields.tsx";
import { SettingsForm } from "../settings-form.tsx";
import { globalMcp } from "./client.ts";
import {
  type McpFormState,
  mcpConfigFromForm,
  mcpFormFromConfig,
  mcpNameIssue,
  parseMcpServersJson,
} from "./form.ts";
import { availableMcpPresets, isMcpPresetChosen } from "./presets.ts";

const NAME_FIELDS = {
  mcp_server_name_invalid: "name",
  mcp_server_name_conflict: "name",
} as const satisfies FieldsByCode;

export function McpConnection({
  name: savedName,
  config,
  taken = [],
  saved,
}: {
  name?: string;
  config?: McpServerEntryInput;
  taken?: readonly string[];
  saved: (name: string) => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(savedName ?? "");
  const [fields, setFields] = useState<McpFormState>(() => mcpFormFromConfig(config));
  const form = useFormAction(NAME_FIELDS);
  const update = (patch: Partial<McpFormState>) =>
    setFields((current) => ({ ...current, ...patch }));
  const presets = savedName === undefined ? availableMcpPresets(taken) : [];
  return (
    <SettingsForm
      label="Save server"
      form={form}
      values={{ name, fields }}
      save={async () => {
        const id = name.trim();
        const nameIssue = savedName === undefined ? mcpNameIssue(id, taken) : undefined;
        if (nameIssue) throw new FieldErrors({ name: t(nameIssue) });
        const built = mcpConfigFromForm({ ...fields, rest: mcpFormFromConfig(config).rest }, t);
        const parsed = validateWithSchema(McpServerEntryInputSchema, built);
        if (!parsed.ok)
          throw new ProblemError({
            text: "Invalid MCP server configuration.",
            detail: formatValidationErrors(parsed.errors),
          });
        await globalMcp.upsertServer(id, { config: parsed.value });
        saved(id);
      }}
    >
      {presets.length > 0 && (
        <fieldset className="mcp-presets">
          <legend>{t("Common servers")}</legend>
          {presets.map((preset) => (
            <button
              key={preset.name}
              type="button"
              className="mcp-preset"
              aria-pressed={isMcpPresetChosen(preset, name, fields)}
              onClick={() => {
                setName(preset.name);
                update(preset.form);
              }}
            >
              {preset.label}
              <span>{t(preset.hint)}</span>
            </button>
          ))}
        </fieldset>
      )}
      {savedName === undefined && (
        <label>
          {t("Server name")}
          <input
            name="mcpServerName"
            {...form.field("name")}
            spellCheck={false}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <FieldError id={form.errorId("name")} message={form.issues.name} />
        </label>
      )}
      <fieldset className="segments w-fit" aria-label={t("Transport")}>
        {(["stdio", "http"] as const).map((transport) => (
          <button
            key={transport}
            type="button"
            className="tab"
            aria-pressed={fields.transport === transport}
            onClick={() => update({ transport })}
          >
            {t(transport === "http" ? "HTTP" : "stdio")}
          </button>
        ))}
      </fieldset>
      {fields.transport === "stdio" ? (
        <>
          <label>
            {t("Command")}
            <input
              name="mcpCommand"
              {...form.field("command")}
              className="font-mono"
              spellCheck={false}
              placeholder="npx -y @modelcontextprotocol/server-filesystem C:/code"
              value={fields.commandLine}
              onChange={(event) => update({ commandLine: event.target.value })}
            />
            <FieldError id={form.errorId("command")} message={form.issues.command} />
          </label>
          <label>
            {t("Working directory")}
            <input
              name="mcpCwd"
              className="font-mono"
              spellCheck={false}
              value={fields.cwd}
              onChange={(event) => update({ cwd: event.target.value })}
            />
          </label>
          <div className="grid gap-2">
            <span className="font-medium">{t("Environment variables")}</span>
            <EnvEditor rows={fields.envRows} change={(envRows) => update({ envRows })} />
          </div>
        </>
      ) : (
        <>
          <label>
            {t("Server URL")}
            <input
              type="url"
              name="mcpUrl"
              {...form.field("url")}
              className="font-mono"
              spellCheck={false}
              placeholder="https://mcp.example.com/mcp"
              value={fields.url}
              onChange={(event) => update({ url: event.target.value })}
            />
            <FieldError id={form.errorId("url")} message={form.issues.url} />
          </label>
          <div className="grid gap-2">
            <span className="font-medium">{t("Headers")}</span>
            <HeadersEditor rows={[...fields.headers]} change={(headers) => update({ headers })} />
          </div>
        </>
      )}
      <label>
        {t("Description")}
        <input
          name="mcpDescription"
          value={fields.description}
          onChange={(event) => update({ description: event.target.value })}
        />
      </label>
    </SettingsForm>
  );
}

export function McpImport({
  taken,
  saved,
  refresh,
}: {
  taken: readonly string[];
  saved: (name: string) => void;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const form = useFormAction({
    mcp_server_name_invalid: "json",
    mcp_server_name_conflict: "json",
    mcp_config_invalid: "json",
  });
  return (
    <SettingsForm
      form={form}
      label="Add servers"
      values={text}
      save={async () => {
        const servers = Object.entries(parseMcpServersJson(text, t)).map(([name, config]) => {
          const nameIssue = mcpNameIssue(name, taken);
          if (nameIssue) throw new FieldErrors({ json: `“${name}” · ${t(nameIssue)}` });
          const parsed = validateWithSchema(McpServerEntryInputSchema, config);
          if (!parsed.ok)
            throw new FieldErrors({
              json: {
                text: "Some server settings are invalid. Check “{name}”.",
                params: { name },
                detail: formatValidationErrors(parsed.errors),
              },
            });
          return [name, parsed.value] as const;
        });
        for (const [index, [name, config]] of servers.entries()) {
          try {
            await globalMcp.upsertServer(name, { config });
          } catch (error) {
            if (index === 0) throw error;
            const left = Object.fromEntries(servers.slice(index));
            setText(JSON.stringify({ mcpServers: left }, null, 2));
            refresh();
            throw new FieldErrors({
              json: {
                text: "Added {done}. “{name}” failed, so what’s left is still in the box.",
                params: {
                  done: servers
                    .slice(0, index)
                    .map(([added]) => added)
                    .join(" · "),
                  name,
                },
                detail: toProblem(error).detail ?? problemText(toProblem(error), t),
              },
            });
          }
        }
        const [first] = servers;
        if (first) saved(first[0]);
      }}
    >
      <textarea
        name="mcpJson"
        {...form.field("json")}
        className="font-mono"
        rows={12}
        spellCheck={false}
        aria-label={t("JSON")}
        placeholder={'{ "mcpServers": { … } }'}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <FieldError id={form.errorId("json")} message={form.issues.json} />
    </SettingsForm>
  );
}
