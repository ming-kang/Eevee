import type { ModelChoice, ProjectSummary, ProviderDetail } from "@eevee/protocol";
import { Check, FolderOpen, Languages, Plug, RotateCw } from "lucide-react";
import { type ReactNode, Suspense, useEffect, useId, useRef, useState } from "react";
import { api, invalidateModelCatalog, useModelCatalog, useQuery } from "./api.ts";
import { ThemeToggle } from "./appearance.tsx";
import { BroadDirectoryNote, DirectoryBrowser } from "./directory-browser.tsx";
import {
  directoryProblems,
  isBroadDirectory,
  resolveProjectTitle,
} from "./directory-browser-core.ts";
import type { Problem } from "./error-messages.ts";
import { checkFields } from "./form-errors.ts";
import { FieldError, useFormAction } from "./form-fields.tsx";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import { ModelCascader } from "./model-picker.tsx";
import {
  isModelAvailable,
  type OnboardingDraft,
  type OnboardingStep,
  onboardingStep,
  readOnboardingDraft,
  writeOnboardingDraft,
} from "./onboarding-core.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { ProjectAvatar } from "./project-avatar.tsx";
import { ModelTestButton, ModelTestResult, useModelTest } from "./providers/model-test.tsx";
import { refreshReadiness } from "./readiness.tsx";
import type { SettingsSection } from "./settings.tsx";
import { Empty, ErrorLine } from "./ui.tsx";
import { SettingsButton } from "./workbench-sidebar.tsx";

const AddProviderDialog = lazyPart(() =>
  import("./providers/add-provider.tsx").then((m) => ({ default: m.AddProviderDialog })),
);

const SignInDialog = lazyPart(() =>
  import("./providers/sign-in.tsx").then((m) => ({ default: m.SignInDialog })),
);

type OpenSettings = (section?: SettingsSection, provider?: string) => void;

export function Welcome({
  ready,
  error,
  retry,
  covered,
  openSettings,
  created,
}: {
  ready: boolean;
  error?: Problem;
  retry: () => void;
  covered: boolean;
  openSettings: OpenSettings;
  created: (project: ProjectSummary, icon: string) => void;
}) {
  const { t, locale, setLocale } = useI18n();
  const catalog = useModelCatalog("available");
  const failure = error || catalog.error;
  return (
    <main className="welcome">
      <ProjectAvatar logo />
      <h1>Eevee</h1>
      <ErrorLine message={failure} />
      {failure ? (
        <button
          type="button"
          className="primary"
          onClick={() => {
            invalidateModelCatalog();
            retry();
          }}
        >
          <RotateCw /> {t("Retry")}
        </button>
      ) : ready && catalog.data ? (
        <Steps
          models={catalog.data.models}
          covered={covered}
          openSettings={openSettings}
          created={created}
        />
      ) : (
        <Empty>{t("Connecting…")}</Empty>
      )}
      <div className="welcome-footer">
        <SettingsButton className="welcome-settings" open={() => openSettings()} />
        <button
          type="button"
          className="welcome-settings"
          lang={locale === "en" ? "zh-CN" : "en"}
          onClick={() => setLocale(locale === "en" ? "zh-CN" : "en")}
        >
          <Languages aria-hidden="true" /> {locale === "en" ? "中文" : "English"}
        </button>
        <ThemeToggle />
      </div>
    </main>
  );
}

function Steps({
  models,
  covered,
  openSettings,
  created,
}: {
  models: NonNullable<ReturnType<typeof useModelCatalog>["data"]>["models"];
  covered: boolean;
  openSettings: OpenSettings;
  created: (project: ProjectSummary, icon: string) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(readOnboardingDraft);
  const [unusable, setUnusable] = useState<Problem>();
  const [connecting, setConnecting] = useState(false);
  const [signingIn, setSigningIn] = useState<ProviderDetail>();
  const [browsing, setBrowsing] = useState(false);
  const providers = useQuery(api.listProviders, models.length);
  const step = onboardingStep(models, draft?.directory);
  const list = useRef<HTMLOListElement>(null);
  const previousStep = useRef(step);
  const busy = covered || connecting || !!signingIn || browsing;
  useEffect(() => {
    if (busy || previousStep.current === step) return;
    previousStep.current = step;
    list.current?.querySelector<HTMLElement>("[data-step-action]")?.focus();
  }, [busy, step]);
  const used = new Set(models.map(({ provider }) => provider));
  const connected = providers.data?.providers
    .filter(({ id }) => used.has(id))
    .map(({ name }) => name)
    .join(" · ");

  function save(next: OnboardingDraft | undefined) {
    setDraft(next);
    writeOnboardingDraft(next);
  }

  function added(provider: ProviderDetail) {
    invalidateModelCatalog();
    refreshReadiness();
    setConnecting(false);
    const { apiKey, oauth } = provider.authMethods;
    const signIn = !provider.configured && (apiKey || oauth);
    setSigningIn(signIn ? provider : undefined);
    if (!signIn && !provider.models.length) openSettings("providers", provider.id);
  }

  return (
    <>
      <ol className="welcome-steps" ref={list}>
        <Step
          index={1}
          title={t("Connect a model")}
          state={stepState("connect", step, models.length > 0)}
          detail={connected}
          change={() => openSettings("providers")}
        >
          <p>{t("Use an API key or sign in to a model provider.")}</p>
          <button
            type="button"
            className="primary"
            data-step-action
            onClick={() => setConnecting(true)}
          >
            <Plug /> {t("Connect a model")}
          </button>
        </Step>
        <Step
          index={2}
          title={t("Choose a directory")}
          state={stepState("directory", step, !!draft?.directory)}
          detail={draft?.directory}
          note={isBroadDirectory(draft?.directory ?? "") && <BroadDirectoryNote />}
          change={() => setBrowsing(true)}
        >
          <p>{t("Eevee reads and writes files in this directory.")}</p>
          <FieldError message={unusable} />
          <button
            type="button"
            className="primary"
            data-step-action
            onClick={() => setBrowsing(true)}
          >
            <FolderOpen /> {t("Choose a directory")}
          </button>
        </Step>
        <Step index={3} title={t("Start")} state={stepState("start", step, false)}>
          {draft && (
            <StartForm
              key={draft.directory}
              draft={draft}
              models={models}
              change={save}
              manage={() => openSettings("providers")}
              unreachable={(problem) => {
                save({ ...draft, directory: "" });
                setUnusable(problem);
              }}
              created={(project) => {
                writeOnboardingDraft(undefined);
                created(project, "eevee");
              }}
            />
          )}
        </Step>
      </ol>
      {connecting && (
        <PanelBoundary dialog={{ title: t("Add provider"), close: () => setConnecting(false) }}>
          <Suspense fallback={null}>
            <ConnectDialog close={() => setConnecting(false)} added={added} />
          </Suspense>
        </PanelBoundary>
      )}
      {signingIn && (
        <PanelBoundary dialog={{ title: signingIn.name, close: () => setSigningIn(undefined) }}>
          <Suspense fallback={null}>
            <SignInDialog provider={signingIn} close={() => setSigningIn(undefined)} done={added} />
          </Suspense>
        </PanelBoundary>
      )}
      {browsing && (
        <DirectoryBrowser
          initialPath={draft?.directory ?? ""}
          close={() => setBrowsing(false)}
          select={(directory) => {
            save({ ...draft, directory });
            setUnusable(undefined);
            setBrowsing(false);
          }}
        />
      )}
    </>
  );
}

function ConnectDialog(props: { close: () => void; added: (provider: ProviderDetail) => void }) {
  const catalog = useQuery(api.getProviderCatalog);
  const providers = useQuery(api.listProviders);
  return (
    <AddProviderDialog
      {...props}
      catalog={catalog.data}
      taken={new Set(providers.data?.providers.map(({ id }) => id))}
      error={catalog.error || providers.error}
    />
  );
}

type StepState = "done" | "current" | "upcoming";

function stepState(own: OnboardingStep, current: OnboardingStep, done: boolean): StepState {
  if (own === current) return "current";
  return done ? "done" : "upcoming";
}

function Step({
  index,
  title,
  state,
  detail,
  note,
  change,
  children,
}: {
  index: number;
  title: string;
  state: StepState;
  detail?: string;
  note?: ReactNode;
  change?: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <li
      className="welcome-step"
      data-state={state}
      aria-current={state === "current" ? "step" : undefined}
    >
      <span className="welcome-step-marker" aria-hidden="true">
        {state === "done" ? <Check /> : index}
      </span>
      <div className="welcome-step-body">
        <h2>
          {title}
          {state === "done" && <span className="sr-only"> · {t("Done")}</span>}
        </h2>
        {state === "done" && detail && <p className="wrap-anywhere">{detail}</p>}
        {state === "done" && note}
        {state === "current" && children}
      </div>
      {state === "done" && change && (
        <button
          type="button"
          className="button"
          aria-label={`${t("Change")} · ${title}`}
          onClick={change}
        >
          {t("Change")}
        </button>
      )}
    </li>
  );
}

function TryModel({ choice }: { choice: ModelChoice }) {
  const { t } = useI18n();
  const test = useModelTest(choice.provider, choice.modelId);
  return (
    <>
      <div className="welcome-test">
        <ModelTestButton test={test} label={t("Test {model}", { model: choice.modelId })} />
        {test.result || test.problem ? (
          <ModelTestResult {...test} />
        ) : (
          <span>{t("Optional. Sends one short request.")}</span>
        )}
      </div>
      <ErrorLine message={test.problem} />
    </>
  );
}

function StartForm({
  draft,
  models,
  change,
  manage,
  unreachable,
  created,
}: {
  draft: OnboardingDraft;
  models: Parameters<typeof isModelAvailable>[1];
  change: (draft: OnboardingDraft) => void;
  manage: () => void;
  unreachable: (problem: Problem) => void;
  created: (project: ProjectSummary) => void;
}) {
  const { t } = useI18n();
  const form = useFormAction();
  const nameId = useId();
  const settings = useQuery(api.getSettings);
  const [picked, setPicked] = useState<ModelChoice>();
  const saved = settings.data?.models?.router;
  const [only] = models.length === 1 ? models : [];
  const chosen = [picked, saved, only && { provider: only.provider, modelId: only.id }].find(
    (choice) => isModelAvailable(choice, models),
  );
  const defaultTitle = resolveProjectTitle(undefined, draft.directory);
  return (
    <form
      {...form.props}
      onSubmit={(event) => {
        event.preventDefault();
        if (form.busy) return;
        void form.run(async () => {
          const title = resolveProjectTitle(draft.title, draft.directory);
          checkFields({
            title: title ? undefined : t("Project title is required."),
            model: chosen ? undefined : t("Choose a model."),
          });
          if (chosen !== saved) await api.patchSettings({ models: { router: chosen } });
          try {
            const { project } = await api.createProject({ title, workspaces: [draft.directory] });
            created(project);
          } catch (error) {
            const problem = directoryProblems(error).get(draft.directory);
            if (!problem) throw error;
            unreachable(problem);
          }
        });
      }}
    >
      <label htmlFor={nameId}>
        {t("Project name")}
        <input
          id={nameId}
          name="projectTitle"
          {...form.field("title")}
          value={draft.title ?? defaultTitle}
          placeholder={defaultTitle}
          onChange={(event) => change({ ...draft, title: event.target.value })}
        />
        <FieldError id={form.errorId("title")} message={form.issues.title} />
      </label>
      <div className="field">
        <span>{t("Model")}</span>
        <ModelCascader
          label={t("Model")}
          models={models}
          value={chosen ?? null}
          manage={manage}
          error={form.issueText("model")}
          disabled={!settings.data && !settings.error}
          onChange={(next) => {
            setPicked(next ?? undefined);
            form.clear("model");
          }}
        />
        <FieldError message={form.issues.model} />
        {chosen && <TryModel key={`${chosen.provider}/${chosen.modelId}`} choice={chosen} />}
      </div>
      <ErrorLine message={form.error} />
      <button type="submit" className="primary" data-step-action disabled={form.busy}>
        {t("Start")}
      </button>
    </form>
  );
}
