import type { AuthType, LoginAuthEvent } from "@eevee/protocol";
import { ExternalLink } from "lucide-react";
import { useEffect, useEffectEvent, useId, useState } from "react";
import { useLocale } from "../i18n.ts";
import { Button, Dialog, ErrorBanner, errorToast, Spinner } from "../ui/index.ts";
import { loginText, useLabels } from "./labels.ts";
import { type LoginApi, loginUrl, type Prompt, watchLogin } from "./session.ts";
import "./login.css";

type LoginDialogProps = {
  api: LoginApi;
  id: string;
  type?: AuthType;
  title: string;
  onClose: () => void;
  onSuccess: () => void;
};

function LoginLink({ value, label }: { value: string; label: string }) {
  const t = useLabels();
  const url = loginUrl(value);
  if (!url) return <ErrorBanner error={t.unsafe} />;
  return (
    <a className="login-link" href={url.href} target="_blank" rel="noopener noreferrer">
      {label} · {url.host} <ExternalLink size={14} aria-hidden="true" />
    </a>
  );
}

function LoginStep({ event }: { event: LoginAuthEvent }) {
  const locale = useLocale();
  const t = useLabels();
  const [copied, setCopied] = useState(false);
  switch (event.type) {
    case "auth_url":
      return (
        <>
          {event.instructions && <span>{loginText(event.instructions, locale)}</span>}
          <LoginLink value={event.url} label={t.authorize} />
        </>
      );
    case "device_code":
      return (
        <>
          <div className="login-code">
            {t.enter} <code>{event.userCode}</code>
            <Button
              size="sm"
              variant="outline"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(event.userCode);
                  setCopied(true);
                } catch (error) {
                  errorToast(t.copyFailed, error);
                }
              }}
            >
              {copied ? t.copied : t.copy}
            </Button>
          </div>
          <LoginLink
            value={event.verificationUriComplete ?? event.verificationUri}
            label={t.verify}
          />
        </>
      );
    case "info":
      return (
        <>
          <span>{loginText(event.message, locale)}</span>
          {event.links?.map(({ url, label }) => (
            <LoginLink key={url} value={url} label={label ? loginText(label, locale) : t.link} />
          ))}
        </>
      );
    case "progress":
      return <span role="status">{loginText(event.message, locale)}</span>;
  }
}

function LoginPrompt({ step, done }: { step: Prompt; done: () => void }) {
  const t = useLabels();
  const locale = useLocale();
  const { prompt } = step;
  const field = useId();
  const [value, setValue] = useState(prompt.type === "select" ? (prompt.options[0]?.id ?? "") : "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();
  const disabled = sending || (!value && prompt.type !== "text");
  return (
    <form
      className="login-stack"
      autoComplete="off"
      onSubmit={async (e) => {
        e.preventDefault();
        if (disabled) return;
        setSending(true);
        setError(undefined);
        try {
          await step.submit(value);
          done();
        } catch (error) {
          setError(error);
          setSending(false);
        }
      }}
    >
      <label htmlFor={field}>
        {loginText(prompt.message, locale)}
        {prompt.type === "select" ? (
          <select
            id={field}
            value={value}
            disabled={sending}
            onChange={(e) => setValue(e.currentTarget.value)}
          >
            {prompt.options.map(({ id, label }) => (
              <option key={id} value={id}>
                {loginText(label, locale)}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={field}
            type={prompt.type === "text" ? "text" : "password"}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={prompt.placeholder}
            value={value}
            disabled={sending}
            onChange={(e) => setValue(e.currentTarget.value)}
          />
        )}
      </label>
      {prompt.type === "select" &&
        prompt.options.map((option) =>
          option.id === value && option.description ? (
            <span key={option.id}>{loginText(option.description, locale)}</span>
          ) : null,
        )}
      {error != null && <ErrorBanner error={error} />}
      <Button variant="solid" type="submit" disabled={disabled} loading={sending}>
        {t.submit}
      </Button>
    </form>
  );
}

function LoginAttempt({
  api,
  id,
  type = "oauth",
  title,
  onClose,
  onSuccess,
  retry,
}: LoginDialogProps & { retry: () => void }) {
  const t = useLabels();
  const [events, setEvents] = useState<{ key: number; event: LoginAuthEvent }[]>([]);
  const [step, ask] = useState<Prompt>();
  const [failure, setFailure] = useState<unknown>();
  const finish = useEffectEvent((complete: boolean) => {
    if (!complete) return setFailure(t.disconnected);
    onSuccess();
    onClose();
  });
  const cancelFailed = useEffectEvent((error: unknown) => errorToast(t.cancelled, error));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let sequence = 0;
    void watchLogin({
      api,
      id,
      type,
      signal,
      ask,
      cancelFailed,
      auth(event) {
        const item = { key: sequence++, event };
        setEvents((previous) => [
          ...(previous.at(-1)?.event.type === "progress" ? previous.slice(0, -1) : previous),
          item,
        ]);
      },
    }).then(
      (complete) => {
        if (!signal.aborted) finish(complete);
      },
      (error) => {
        if (!signal.aborted) setFailure(error);
      },
    );
    return () => controller.abort();
  }, [api, id, type]);
  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{failure != null ? t.close : t.cancel}</Button>
          {failure != null && (
            <Button variant="solid" onClick={retry}>
              {t.retry}
            </Button>
          )}
        </>
      }
    >
      {failure != null ? (
        <ErrorBanner title={t.failed} error={failure} />
      ) : (
        <div className="login-stack">
          {events.map(({ key, event }) => (
            <LoginStep key={key} event={event} />
          ))}
          {step ? (
            <LoginPrompt
              key={step.prompt.promptId}
              step={step}
              done={() => ask((current) => (current === step ? undefined : current))}
            />
          ) : (
            events.at(-1)?.event.type !== "progress" && (
              <span role="status">
                <Spinner /> {t.wait}
              </span>
            )
          )}
        </div>
      )}
    </Dialog>
  );
}

export function LoginDialog(props: LoginDialogProps) {
  const [attempt, setAttempt] = useState(0);
  return (
    <LoginAttempt
      key={`${props.id}:${props.type}:${attempt}`}
      {...props}
      retry={() => setAttempt(attempt + 1)}
    />
  );
}
