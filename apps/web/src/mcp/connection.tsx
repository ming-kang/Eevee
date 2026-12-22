import {
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  parseWithSchema,
} from "@eevee/protocol";
import { useState } from "react";
import { EnvEditor } from "../env-editor.tsx";
import { FieldErrors } from "../form-errors.ts";
import { FieldError, useFormAction } from "../form-fields.tsx";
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
  const [fields, setFields] = useState<McpFormState>(() => mcpFormFromConfig(config));
  const form = useFormAction();
  const update = (patch: Partial<McpFormState>) =>
    setFields((current) => ({ ...current, ...patch }));
  return (
    <SettingsForm
      label="Save server"
      form={form}
      values={fields}
      save={async () => {
        const id = name.trim();
        if (!id) throw new FieldErrors({ name: t("Server name is required.") });
        const built = mcpConfigFromForm({ ...fields, rest: mcpFormFromConfig(config).rest }, t);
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

export function McpImport({ saved }: { saved: (name: string) => void }) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const form = useFormAction();
  return (
    <SettingsForm
      form={form}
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
