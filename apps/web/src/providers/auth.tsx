import type { LoginAuthEvent, LoginPromptEvent, ProviderDetail } from "@eevee/protocol";
import { Copy, ExternalLink } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api, useAction } from "../api.ts";
import { describeApiProblem, type Problem, ProblemError, toProblem } from "../error-messages.ts";
import { useFormAction } from "../form-fields.tsx";
import { useI18n } from "../i18n.tsx";
import { credentialSource } from "../provider-form.ts";
import { Select } from "../select.tsx";
import { showError, showToast } from "../toast.tsx";
import { ConfirmDialog, ErrorLine } from "../ui.tsx";
import { SecretInput } from "./fields.tsx";
import { loginText } from "./login-text.ts";

function LoginLink({ url, label }: { url: string; label: string }) {
  if (!/^https?:\/\//i.test(url)) return null;
  return (
    <a href={url} target="_blank" rel="noreferrer" className="button justify-self-start">
      <ExternalLink /> {label}
    </a>
  );
}

function LoginEvent({ event }: { event: LoginAuthEvent }) {
  const { t } = useI18n();
  switch (event.type) {
    case "auth_url":
      return (
        <>
          {event.instructions && <p>{loginText(event.instructions, t)}</p>}
          <LoginLink url={event.url} label={t("Open authorization page")} />
        </>
      );
    case "device_code":
      return (
        <>
          <p className="flex flex-wrap items-center gap-2">
            {t("Enter this code on the verification page:")}
            <code className="provider-device-code">{event.userCode}</code>
            <button
              type="button"
              className="icon"
              aria-label={t("Copy code")}
              title={t("Copy code")}
              onClick={() =>
                void navigator.clipboard.writeText(event.userCode).then(
                  () => showToast("Code copied"),
                  () => showError("Copy failed"),
                )
              }
            >
              <Copy />
            </button>
          </p>
          <LoginLink url={event.verificationUri} label={t("Open verification page")} />
        </>
      );
    case "info":
      return (
        <>
          <p>{loginText(event.message, t)}</p>
          {event.links?.map(({ url, label }) => (
            <LoginLink key={url} url={url} label={label ? loginText(label, t) : t("Open link")} />
          ))}
        </>
      );
    case "progress":
      return <p role="status">{loginText(event.message, t)}</p>;
  }
}

export function OAuthPanel({
  providerId,
  label,
  client,
  refresh,
  promptLabel,
}: {
  providerId: string;
  label: string;
  client: Pick<
    typeof api,
    "startProviderLogin" | "streamLoginSession" | "submitLoginInput" | "cancelLoginSession"
  >;
  refresh: () => void | Promise<void>;
  promptLabel?: string;
}) {
  const { t } = useI18n();
  const active = useRef<{ controller: AbortController; id?: string } | undefined>(undefined);
  const [signingIn, setSigningIn] = useState(false);
  const [events, setEvents] = useState<Array<{ id: number; event: LoginAuthEvent }>>([]);
  const [prompt, setPrompt] = useState<LoginPromptEvent>();
  const [input, setInput] = useState("");
  const [error, setError] = useState<Problem>();
  const submit = useAction();
  const promptId = useId();
  const question = prompt && (promptLabel ?? loginText(prompt.message, t));
  const optional = prompt?.type === "text";

  useEffect(
    () => () => {
      const session = active.current;
      active.current = undefined;
      session?.controller.abort();
      if (session?.id) void client.cancelLoginSession(providerId, session.id).catch(() => {});
    },
    [client, providerId],
  );

  async function start() {
    const session: NonNullable<typeof active.current> = { controller: new AbortController() };
    active.current = session;
    setSigningIn(true);
    setError(undefined);
    setEvents([]);
    setPrompt(undefined);
    try {
      const { sessionId } = await client.startProviderLogin(providerId, { type: "oauth" });
      if (active.current !== session) {
        await client.cancelLoginSession(providerId, sessionId);
        return;
      }
      session.id = sessionId;
      let eventId = 0;
      for await (const event of client.streamLoginSession(providerId, sessionId, {
        signal: session.controller.signal,
      })) {
        if (active.current !== session) return;
        if (event.type === "auth") {
          const entry = { id: eventId++, event: event.event };
          setEvents((current) => [...current, entry]);
        } else if (event.type === "prompt") {
          setPrompt(event.prompt);
          setInput(event.prompt.type === "select" ? (event.prompt.options[0]?.id ?? "") : "");
        } else if (event.type === "complete") {
          setPrompt(undefined);
          setEvents([]);
          setSigningIn(false);
          await refresh();
          return;
        } else {
          throw new ProblemError(describeApiProblem(event.error));
        }
      }
      throw new ProblemError({ text: "The login connection closed before completion." });
    } catch (err) {
      if (active.current === session) {
        setError(toProblem(err));
        setPrompt(undefined);
        setSigningIn(false);
        if (session.id) void client.cancelLoginSession(providerId, session.id).catch(() => {});
      }
    } finally {
      if (active.current === session) active.current = undefined;
    }
  }

  function cancel() {
    const session = active.current;
    active.current = undefined;
    session?.controller.abort();
    setPrompt(undefined);
    setEvents([]);
    setSigningIn(false);
    if (session?.id)
      void client
        .cancelLoginSession(providerId, session.id)
        .catch((err) => setError(toProblem(err)));
  }

  return (
    <div className="provider-oauth">
      {signingIn ? (
        <button type="button" className="button justify-self-start" onClick={cancel}>
          {t("Cancel login")}
        </button>
      ) : (
        <button type="button" className="button justify-self-start" onClick={() => void start()}>
          {label}
        </button>
      )}
      {events.map(({ id, event }) => (
        <LoginEvent key={id} event={event} />
      ))}
      {prompt && (
        <form
          className="grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const sessionId = active.current?.id;
            if (!sessionId) return;
            void submit.run(async () => {
              await client.submitLoginInput(providerId, sessionId, {
                promptId: prompt.promptId,
                value: input,
              });
              setPrompt((current) => (current === prompt ? undefined : current));
            });
          }}
        >
          {prompt.type === "select" ? (
            <div className="field">
              <span>{question}</span>
              <Select
                id={promptId}
                variant="field"
                ariaLabel={question}
                value={input}
                options={prompt.options.map(({ id, label }) => ({
                  value: id,
                  label: loginText(label, t),
                }))}
                onChange={setInput}
              />
            </div>
          ) : (
            <label htmlFor={promptId}>
              {question}
              <input
                id={promptId}
                type={prompt.type === "secret" ? "password" : "text"}
                autoComplete="off"
                placeholder={prompt.placeholder}
                value={input}
                onChange={(event) => setInput(event.target.value)}
              />
            </label>
          )}
          <button
            className="primary justify-self-start"
            type="submit"
            disabled={submit.busy || (!input && !optional)}
          >
            {t("Submit")}
          </button>
          <ErrorLine message={submit.error} />
        </form>
      )}
      <ErrorLine message={error} />
    </div>
  );
}

export function ProviderAuth({
  provider,
  refresh,
}: {
  provider: ProviderDetail;
  refresh: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [key, setKey] = useState("");
  const [saved, setSaved] = useState<"Key saved" | "Key removed" | "Signed out">();
  const action = useFormAction({ api_key_required: "key" });
  const credential =
    provider.authAccountLabel ??
    (provider.configured && !provider.canSignOut ? credentialSource(provider) : undefined);
  const usesKey = provider.authType === "api_key";
  const [confirming, setConfirming] = useState(false);
  const signOut = () =>
    void action.run(async () => {
      await api.logoutProvider(provider.id);
      await refresh();
      setSaved(usesKey ? "Key removed" : "Signed out");
    });
  return (
    <section className="settings-section">
      {provider.authMethods.apiKey && (
        <form
          {...action.props}
          onSubmit={(event) => {
            event.preventDefault();
            void action.run(async () => {
              await api.setProviderApiKey(provider.id, { key: key.trim() });
              setKey("");
              await refresh();
              setSaved("Key saved");
            });
          }}
        >
          <SecretInput
            value={key}
            change={(value) => {
              setKey(value);
              setSaved(undefined);
              action.reset();
            }}
            placeholder={provider.authPreview}
            error={action.issues.key}
          >
            <button type="submit" className="button" disabled={action.busy || !key.trim()}>
              {t("Save key")}
            </button>
          </SecretInput>
        </form>
      )}
      {provider.authMethods.oauth && (
        <OAuthPanel
          providerId={provider.id}
          label={
            provider.configured && provider.authType === "oauth"
              ? t("Sign in again")
              : provider.authMethods.oauthLabel
                ? t("Sign in to {provider}", { provider: provider.name })
                : t("Sign in with OAuth")
          }
          client={api}
          refresh={refresh}
        />
      )}
      {(provider.canSignOut || credential) && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          {provider.canSignOut && (
            <button
              type="button"
              className="button"
              disabled={action.busy}
              onClick={usesKey ? () => setConfirming(true) : signOut}
            >
              {t(usesKey ? "Remove key" : "Sign out")}
            </button>
          )}
          {credential}
        </div>
      )}
      {saved && (
        <span role="status" className="text-xs text-muted">
          {t(saved)}
        </span>
      )}
      <ErrorLine message={action.error} />
      {confirming && (
        <ConfirmDialog
          title={t("Remove key")}
          message={t(
            "Eevee deletes the saved key for {provider} and can’t use its models until you enter one again.",
            { provider: provider.name },
          )}
          confirm={t("Remove key")}
          onClose={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            signOut();
          }}
        />
      )}
    </section>
  );
}
