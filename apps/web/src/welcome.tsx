import type {
  ModelChoice,
  ModelInfo,
  ModelProfilesDocument,
  ProjectSummary,
  ProviderDetail,
} from "@eevee/protocol";
import { ArrowLeft, ChevronRight, FolderOpen, Languages, Plug, Plus, RotateCw } from "lucide-react";
import { type ReactNode, Suspense, useEffect, useId, useRef, useState } from "react";
import { api, invalidateModelCatalog, useModelCatalog, useQuery } from "./api.ts";
import { ThemeToggle } from "./appearance.tsx";
import { BroadDirectoryNote, DirectoryBrowser } from "./directory-browser.tsx";
import {
  directoryName,
  directoryProblems,
  isBroadDirectory,
  resolveProjectTitle,
} from "./directory-browser-core.ts";
import type { Problem } from "./error-messages.ts";
import { checkFields } from "./form-errors.ts";
import { FieldError, type FormAction, useFormAction } from "./form-fields.tsx";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import { ModelCascader } from "./model-picker.tsx";
import {
  firstUnfinishedStep,
  isModelAvailable,
  ONBOARDING_STEPS,
  type OnboardingDraft,
  type OnboardingPhase,
  type OnboardingStep,
  onboardingProfiles,
  type PickedProfiles,
  readOnboardingDraft,
  saveOnboardingProfiles,
  shownStep,
  writeOnboardingDraft,
} from "./onboarding-core.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { ProjectAvatar } from "./project-avatar.tsx";
import { providerName } from "./providers/login-text.ts";
import { ModelTestButton, ModelTestResult, useModelTest } from "./providers/model-test.tsx";
import { refreshReadiness } from "./readiness.tsx";
import type { SettingsSection } from "./settings.tsx";
import { Empty, ErrorLine } from "./ui.tsx";
import { WelcomePreview } from "./welcome-preview.tsx";
import { SettingsButton } from "./workbench-sidebar.tsx";

const AddProviderDialog = lazyPart(() =>
  import("./providers/add-provider.tsx").then((m) => ({ default: m.AddProviderDialog })),
);

const SignInDialog = lazyPart(() =>
  import("./providers/sign-in.tsx").then((m) => ({ default: m.SignInDialog })),
);

type OpenSettings = (section?: SettingsSection, provider?: string) => void;

type SetupConfig = { router: ModelChoice | null; profiles: ModelProfilesDocument };

export function Welcome({
  phase,
  error,
  retry,
  covered,
  openSettings,
  created,
}: {
  phase: OnboardingPhase;
  error?: Problem;
  retry: () => void;
  covered: boolean;
  openSettings: OpenSettings;
  created: (project: ProjectSummary, icon: string) => void;
}) {
  const { t, locale, setLocale } = useI18n();
  const loadSetup = phase !== "wait";
  const catalog = useModelCatalog(loadSetup ? "available" : undefined);
  const [revision, setRevision] = useState(0);
  const settings = useQuery(api.getSettings, revision, loadSetup);
  const profiles = useQuery(api.getModelProfiles, revision, loadSetup);
  const [config, setConfig] = useState<SetupConfig>();
  const wasCovered = useRef(covered);
  useEffect(() => {
    if (wasCovered.current && !covered) setRevision((current) => current + 1);
    wasCovered.current = covered;
  }, [covered]);
  useEffect(() => {
    if (settings.data && profiles.data)
      setConfig({ router: settings.data.models?.router ?? null, profiles: profiles.data });
  }, [settings.data, profiles.data]);
  const failure = error || catalog.error || settings.error || profiles.error;
  return (
    <main className="welcome">
      <header className="welcome-bar">
        <span className="welcome-brand">
          <ProjectAvatar logo /> Eevee
        </span>
        <SettingsButton className="welcome-tool" open={() => openSettings()} />
        <button
          type="button"
          className="welcome-tool"
          lang={locale === "en" ? "zh-CN" : "en"}
          onClick={() => setLocale(locale === "en" ? "zh-CN" : "en")}
        >
          <Languages aria-hidden="true" /> {locale === "en" ? "中文" : "English"}
        </button>
        <ThemeToggle />
      </header>
      {!failure && phase === "ready" && catalog.data && config ? (
        <Setup
          models={catalog.data.models}
          config={config}
          setConfig={setConfig}
          covered={covered}
          openSettings={openSettings}
          created={created}
        />
      ) : (
        <div className="welcome-pending">
          <ErrorLine message={failure} />
          {failure ? (
            <button
              type="button"
              className="primary"
              onClick={() => {
                invalidateModelCatalog();
                setRevision((current) => current + 1);
                retry();
              }}
            >
              <RotateCw /> {t("Retry")}
            </button>
          ) : (
            <Empty>{t("Connecting…")}</Empty>
          )}
        </div>
      )}
    </main>
  );
}

function Setup({
  models,
  config,
  setConfig,
  covered,
  openSettings,
  created,
}: {
  models: readonly ModelInfo[];
  config: SetupConfig;
  setConfig: (config: SetupConfig) => void;
  covered: boolean;
  openSettings: OpenSettings;
  created: (project: ProjectSummary, icon: string) => void;
}) {
  const [draft, setDraft] = useState(readOnboardingDraft);
  const [pickedRouter, setPickedRouter] = useState<ModelChoice>();
  const [picked, setPicked] = useState<PickedProfiles>({});
  const [back, setBack] = useState(false);
  const unfinished = firstUnfinishedStep(models, config.router, config.profiles);
  const step = shownStep(draft.step, unfinished);
  const reached = ONBOARDING_STEPS.indexOf(step);
  const [only] = models.length === 1 ? models : [];
  const router =
    [pickedRouter, config.router, only && { provider: only.provider, modelId: only.id }].find(
      (choice) => isModelAvailable(choice, models),
    ) ?? null;
  const profiles = onboardingProfiles(config.profiles, picked, router, models);
  const manage = () => openSettings("providers");
  const stage = useRef<HTMLDivElement>(null);
  const previousStep = useRef(step);
  useEffect(() => {
    if (covered || previousStep.current === step) return;
    previousStep.current = step;
    stage.current?.querySelector("h1")?.focus({ preventScroll: true });
  }, [covered, step]);

  function save(next: OnboardingDraft) {
    setDraft(next);
    writeOnboardingDraft(next);
  }

  function go(next: OnboardingStep) {
    setBack(ONBOARDING_STEPS.indexOf(next) < reached);
    save({ ...draft, step: next });
  }

  function screen() {
    switch (step) {
      case "providers":
        return (
          <ProvidersScreen models={models} openSettings={openSettings} next={() => go("router")} />
        );
      case "router":
        return (
          <RouterScreen
            models={models}
            choice={router}
            choose={setPickedRouter}
            manage={manage}
            back={() => go("providers")}
            save={async (choice) => {
              const saved = await api.patchSettings({ models: { router: choice } });
              setConfig({ ...config, router: saved.models?.router ?? null });
              refreshReadiness();
              go("workers");
            }}
          />
        );
      case "workers":
        return (
          <WorkersScreen
            models={models}
            profiles={profiles}
            choose={(id, model) => setPicked({ ...picked, [id]: model })}
            manage={manage}
            back={() => go("router")}
            save={async () => {
              const saved = await api.putModelProfiles(
                saveOnboardingProfiles(await api.getModelProfiles(), profiles.rows, picked),
              );
              setConfig({ ...config, profiles: saved });
              setPicked({});
              refreshReadiness();
              go("project");
            }}
          />
        );
      case "project":
        return (
          <ProjectScreen
            draft={draft}
            change={save}
            back={() => go("workers")}
            created={(project) => {
              writeOnboardingDraft(undefined);
              created(project, "eevee");
            }}
          />
        );
    }
  }

  const title = draft.directory ? resolveProjectTitle(draft.title, draft.directory) : draft.title;
  return (
    <div className="welcome-stage" ref={stage}>
      <div className="welcome-screen" key={step} data-back={back || undefined}>
        {screen()}
      </div>
      <WelcomePreview
        step={step}
        models={models}
        router={reached >= ONBOARDING_STEPS.indexOf("router") ? router : undefined}
        profiles={reached >= ONBOARDING_STEPS.indexOf("workers") ? profiles.rows : undefined}
        project={title}
        directory={draft.directory}
      />
    </div>
  );
}

function Screen({
  step,
  title,
  description,
  form,
  submit,
  action,
  disabled,
  back,
  children,
}: {
  step: OnboardingStep;
  title: string;
  description: string;
  form: FormAction;
  submit: () => Promise<void>;
  action: ReactNode;
  disabled?: boolean;
  back?: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <form
      {...form.props}
      onSubmit={(event) => {
        event.preventDefault();
        if (!form.busy && !disabled) void form.run(submit);
      }}
    >
      <div className="welcome-heading">
        <span>
          {t("Step {step} of {total}", {
            step: ONBOARDING_STEPS.indexOf(step) + 1,
            total: ONBOARDING_STEPS.length,
          })}
        </span>
        <h1 tabIndex={-1}>{title}</h1>
        <p>{description}</p>
      </div>
      <div className="welcome-content">
        {children}
        <ErrorLine message={form.error} />
      </div>
      <footer className="welcome-actions">
        {back && (
          <button type="button" className="welcome-tool" disabled={form.busy} onClick={back}>
            <ArrowLeft aria-hidden="true" /> {t("Back")}
          </button>
        )}
        <button type="submit" className="primary" disabled={disabled || form.busy}>
          {action}
        </button>
      </footer>
    </form>
  );
}

function ProvidersScreen({
  models,
  openSettings,
  next,
}: {
  models: readonly ModelInfo[];
  openSettings: OpenSettings;
  next: () => void;
}) {
  const { t } = useI18n();
  const form = useFormAction();
  const [connecting, setConnecting] = useState(false);
  const [signingIn, setSigningIn] = useState<ProviderDetail>();
  const providers = useQuery(api.listProviders, models.length);
  const connected = Array.from(
    Map.groupBy(models, ({ provider }) => provider),
    ([id, offered]) => ({
      id,
      name: providers.data?.providers.find((provider) => provider.id === id)?.name ?? id,
      count: offered.length,
    }),
  );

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
      <Screen
        step="providers"
        title={t("Connect a provider")}
        description={t(
          "Sign in with a supported subscription or use an API key. You can connect multiple providers.",
        )}
        form={form}
        submit={async () => next()}
        action={t("Continue")}
        disabled={!connected.length}
      >
        {connected.length === 0 ? (
          <button type="button" className="welcome-tile" onClick={() => setConnecting(true)}>
            <Plug aria-hidden="true" />
            <span>
              <strong>{t("Add provider")}</strong>
              <span>{t("Sign in or use an API key")}</span>
            </span>
            <ChevronRight aria-hidden="true" />
          </button>
        ) : (
          <>
            <ul className="welcome-card">
              {connected.map(({ id, name, count }) => (
                <li key={id}>
                  <button
                    type="button"
                    className="welcome-provider"
                    onClick={() => openSettings("providers", id)}
                  >
                    <strong>{providerName({ id, name }, t)}</strong>
                    <span>{t("{count} models", { count })}</span>
                    <ChevronRight aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" className="welcome-tool" onClick={() => setConnecting(true)}>
              <Plus aria-hidden="true" /> {t("Add provider")}
            </button>
          </>
        )}
      </Screen>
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
    </>
  );
}

function ConnectDialog(props: { close: () => void; added: (provider: ProviderDetail) => void }) {
  const catalog = useQuery(api.getProviderCatalog);
  const providers = useQuery(api.listProviders);
  return (
    <AddProviderDialog
      {...props}
      setup
      catalog={catalog.data}
      taken={new Set(providers.data?.providers.map(({ id }) => id))}
      error={catalog.error || providers.error}
    />
  );
}

function TryModel({ choice }: { choice: ModelChoice }) {
  const { t } = useI18n();
  const test = useModelTest(choice.provider, choice.modelId);
  return (
    <>
      <div className="welcome-test">
        <ModelTestButton test={test} label={t("Test {model}", { model: choice.modelId })} />
        <ModelTestResult {...test} />
      </div>
      <ErrorLine message={test.problem} />
    </>
  );
}

function RouterScreen({
  models,
  choice,
  choose,
  manage,
  back,
  save,
}: {
  models: readonly ModelInfo[];
  choice: ModelChoice | null;
  choose: (choice: ModelChoice | undefined) => void;
  manage: () => void;
  back: () => void;
  save: (choice: ModelChoice) => Promise<void>;
}) {
  const { t } = useI18n();
  const form = useFormAction();
  return (
    <Screen
      step="router"
      title={t("Choose the Router model")}
      description={t(
        "The Router is your general agent: it works with you directly and brings in Workers when helpful. Pick a model you trust.",
      )}
      form={form}
      submit={async () => {
        checkFields({ model: choice ? undefined : t("Choose a model.") });
        if (choice) await save(choice);
      }}
      action={t("Continue")}
      back={back}
    >
      <ModelCascader
        label={t("Router model")}
        models={models}
        value={choice}
        manage={manage}
        error={form.issueText("model")}
        disabled={form.busy}
        onChange={(next) => {
          choose(next ?? undefined);
          form.clear("model");
        }}
      />
      <FieldError message={form.issues.model} />
      {choice && <TryModel key={`${choice.provider}/${choice.modelId}`} choice={choice} />}
    </Screen>
  );
}

function WorkersScreen({
  models,
  profiles,
  choose,
  manage,
  back,
  save,
}: {
  models: readonly ModelInfo[];
  profiles: ReturnType<typeof onboardingProfiles>;
  choose: (id: keyof PickedProfiles, model: ModelChoice | null) => void;
  manage: () => void;
  back: () => void;
  save: () => Promise<void>;
}) {
  const { t } = useI18n();
  const form = useFormAction();
  return (
    <Screen
      step="workers"
      title={t("Set up Worker profiles")}
      description={t(
        "Workers take on delegated parts in their own context. Give the Router profiles it can draw on; it only sees the ones with a model.",
      )}
      form={form}
      submit={async () => {
        checkFields({
          model: profiles.ready ? undefined : t("Choose a model for at least one Worker profile."),
        });
        await save();
      }}
      action={t("Continue")}
      back={back}
    >
      <ul className="welcome-card">
        {profiles.rows.map(({ id, description, model }) => (
          <li key={id} className="welcome-profile">
            <div>
              <strong>{id}</strong>
              <span>{t(description)}</span>
            </div>
            <ModelCascader
              label={id}
              allowDefault
              emptyLabel="Not set"
              models={models}
              value={model}
              manage={manage}
              disabled={form.busy}
              onChange={(next) => {
                choose(id, next);
                form.clear("model");
              }}
            />
          </li>
        ))}
        {profiles.custom.map(({ id, description }) => (
          <li key={id} className="welcome-profile">
            <div>
              <strong>{id}</strong>
              <span>{description}</span>
            </div>
          </li>
        ))}
      </ul>
      <FieldError message={form.issues.model} />
    </Screen>
  );
}

function ProjectScreen({
  draft,
  change,
  back,
  created,
}: {
  draft: OnboardingDraft;
  change: (draft: OnboardingDraft) => void;
  back: () => void;
  created: (project: ProjectSummary) => void;
}) {
  const { t } = useI18n();
  const form = useFormAction();
  const nameId = useId();
  const [browsing, setBrowsing] = useState(false);
  const { directory = "" } = draft;
  const defaultTitle = resolveProjectTitle(undefined, directory);
  return (
    <>
      <Screen
        step="project"
        title={t("Pick a project to start with")}
        description={t("Eevee reads and changes files in the folder you choose.")}
        form={form}
        submit={async () => {
          const title = resolveProjectTitle(draft.title, directory);
          checkFields({
            directory: directory ? undefined : t("Choose a directory."),
            title: title || !directory ? undefined : t("Project title is required."),
          });
          try {
            const { project } = await api.createProject({ title, workspaces: [directory] });
            created(project);
          } catch (error) {
            const problem = directoryProblems(error).get(directory);
            if (!problem) throw error;
            checkFields({ directory: problem });
          }
        }}
        action={t("Start")}
        back={back}
      >
        <button
          type="button"
          className="welcome-tile"
          {...form.field("directory")}
          data-invalid={form.issues.directory ? true : undefined}
          onClick={() => setBrowsing(true)}
        >
          <FolderOpen aria-hidden="true" />
          <span>
            <strong>
              {directory ? directoryName(directory) || directory : t("Choose a folder")}
            </strong>
            <span>{directory || t("Anywhere on this computer")}</span>
          </span>
          <ChevronRight aria-hidden="true" />
        </button>
        <FieldError id={form.errorId("directory")} message={form.issues.directory} />
        {isBroadDirectory(directory) && <BroadDirectoryNote />}
        {directory && (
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
        )}
      </Screen>
      {browsing && (
        <DirectoryBrowser
          initialPath={directory}
          close={() => setBrowsing(false)}
          select={(selected) => {
            change({ ...draft, directory: selected });
            form.clear("directory");
            setBrowsing(false);
          }}
        />
      )}
    </>
  );
}
