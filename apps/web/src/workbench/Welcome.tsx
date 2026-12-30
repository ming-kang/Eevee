import type { ProjectId } from "@eevee/protocol";
import { ArrowLeft, Plus } from "lucide-react";
import { useEffect } from "react";
import { client } from "../lib/client.ts";
import { errorDetail } from "../lib/errors.ts";
import { useQuery } from "../lib/use-query.ts";
import { runAction } from "../lib/workbench-actions.ts";
import { navigate } from "../router-store.ts";
import { useProjects } from "../store/projects-store.ts";
import { SettingsSurface } from "../surfaces/settings/SettingsSurface.tsx";
import { Button, ErrorBanner, Spinner } from "../ui/index.ts";
import { useLabels } from "./labels.ts";
import { ProjectAvatar } from "./project-icons.tsx";
import { ProjectMenu, Tools } from "./Sidebar.tsx";

function Readiness() {
  const t = useLabels();
  const { loading, data, error, refresh } = useQuery("new-project:ready", true, client.ready);
  useEffect(() => {
    window.addEventListener("eevee:settings-changed", refresh);
    return () => window.removeEventListener("eevee:settings-changed", refresh);
  }, [refresh]);
  if (error !== undefined)
    return <ErrorBanner error={error} title={t.readyFail} onRetry={refresh} />;
  if (loading && !data) return <Spinner />;
  const issue = data?.issues.find((item) => item.area === "auth") ?? data?.issues[0];
  if (!issue) return null;
  const provider = issue.area === "auth";
  return (
    <div className="wb-setup" role="status">
      <span>{errorDetail(issue)}</span>
      <Button
        variant="outline"
        onClick={() =>
          navigate({
            view: "settings",
            section: "models",
            entry: provider ? "providers" : undefined,
            q: provider ? issue.provider : undefined,
          })
        }
      >
        {provider ? t.provider : t.model}
      </Button>
    </div>
  );
}

function Start({ missing }: { missing?: ProjectId }) {
  const t = useLabels();
  const { error, unreadable, projects, refresh } = useProjects();
  const unavailable = !!missing || !!unreadable.length || error !== undefined;
  const failed = missing ? unreadable.includes(missing) : !!unreadable.length;
  return (
    <div className="wb-welcome">
      <ProjectAvatar logo />
      <h1>
        {error !== undefined ? t.loadFailed : failed ? t.unreadable : missing ? t.unknown : t.empty}
      </h1>
      {missing && <p>{missing}</p>}
      {error !== undefined ? (
        <ErrorBanner error={error} onRetry={refresh} />
      ) : unavailable ? (
        <Button variant="outline" onClick={refresh}>
          {t.retry}
        </Button>
      ) : (
        <>
          <p>{t.intro}</p>
          <Readiness />
        </>
      )}
      <div className="wb-start-actions">
        {projects.length > 0 && (
          <Button variant="outline" onClick={() => navigate({ view: "projects" })}>
            {t.back}
          </Button>
        )}
        <Button variant="solid" onClick={() => runAction("new-project")}>
          <Plus size={16} />
          {t.newProject}
        </Button>
      </div>
    </div>
  );
}

export function Welcome({ missing, settings }: { missing?: ProjectId; settings: boolean }) {
  const t = useLabels();
  useEffect(() => {
    document.title = settings ? `${t.settings} · Eevee` : "Eevee";
  }, [settings, t]);
  return (
    <main className="wb-global">
      <header className="app-heading">
        {settings ? (
          <Button onClick={() => navigate({ view: "projects" })}>
            <ArrowLeft size={16} />
            {t.back}
          </Button>
        ) : (
          <ProjectMenu />
        )}
        {!settings && <Tools />}
      </header>
      <div className="app-content">
        {settings ? <SettingsSurface active /> : <Start missing={missing} />}
      </div>
    </main>
  );
}
