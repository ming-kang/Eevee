import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { client } from "../lib/client.ts";
import { getRoute, navigate } from "../router-store.ts";
import { projectCreated } from "../store/projects-store.ts";
import { Button, Dialog, ErrorBanner, pushToast } from "../ui/index.ts";
import { useLabels } from "./labels.ts";
import { directoryTitle } from "./project-form/fields.ts";
import {
  EnvEditor,
  type EnvRow,
  projectEnvFromRows,
  WorkspaceFields,
  workspaceEdits,
  workspaceRows,
} from "./project-form/index.ts";
import { ProjectIconPicker, setProjectIcon } from "./project-icons.tsx";

export function NewProject({ close }: { close: () => void }) {
  const t = useLabels();
  const [rows, setRows] = useState(() => workspaceRows());
  const [variables, setVariables] = useState<EnvRow[]>([]);
  const [icon, setIcon] = useState("eevee");
  const [title, setTitle] = useState("");
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<unknown>();
  const form = useRef<HTMLFormElement>(null);
  const formId = useId();
  const { roots, issues } = workspaceEdits(rows);
  const fallback = directoryTitle(roots[0]?.path ?? "");
  const envResult = projectEnvFromRows(variables);
  const valid = !Object.keys(issues).length && "env" in envResult;
  const dirty = !!(
    title ||
    instructions ||
    icon !== "eevee" ||
    rows.some((row) => row.value) ||
    variables.some((row) => row.value || row.name)
  );
  useLayoutEffect(() => {
    form.current?.querySelector("input")?.focus();
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function cancel() {
    if (!busy) {
      if (dirty) setConfirm(true);
      else close();
    }
  }
  async function create() {
    if (!valid || busy || !("env" in envResult)) return;
    const route = getRoute();
    setBusy(true);
    setError(undefined);
    try {
      const { project } = await client.createProject({
        title: title.trim() || fallback || undefined,
        workspaces: roots.map((row) => row.path),
        sharedInstructions: instructions || undefined,
        env: Object.keys(envResult.env).length ? envResult.env : undefined,
      });
      if (!projectCreated(project)) throw new Error(t.unknown);
      setProjectIcon(project.id, icon);
      const open = () => navigate({ projectId: project.id, view: "board" });
      close();
      if (route === getRoute()) open();
      else
        pushToast({
          title: t.created,
          detail: project.title,
          action: { label: t.open, run: open },
        });
    } catch (error) {
      setError(error);
      setBusy(false);
    }
  }
  return (
    <>
      <Dialog
        open
        title={t.newProject}
        onClose={cancel}
        className="wb-create"
        footer={
          <>
            <Button disabled={busy} onClick={cancel}>
              {t.cancel}
            </Button>
            <Button variant="solid" type="submit" form={formId} disabled={!valid} loading={busy}>
              {t.create}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          ref={form}
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <fieldset className="wb-create-body" disabled={busy}>
            <WorkspaceFields rows={rows} onChange={setRows} disabled={busy} />
            <label>
              {t.projectName}
              <input
                className="wb-create-name"
                name="projectTitle"
                placeholder={fallback || t.defaultName}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <ProjectIconPicker value={icon} onChange={setIcon} />
            <details>
              <summary>{t.more}</summary>
              <label>
                {t.instructions}
                <textarea
                  rows={3}
                  value={instructions}
                  onChange={(event) => setInstructions(event.target.value)}
                />
              </label>
              <EnvEditor rows={variables} onChange={setVariables} disabled={busy} />
            </details>
            {error !== undefined && <ErrorBanner title={t.createFail} error={error} />}
          </fieldset>
        </form>
      </Dialog>
      <Dialog
        title={t.discard}
        width="sm"
        open={confirm}
        onClose={() => setConfirm(false)}
        footer={
          <>
            <Button onClick={() => setConfirm(false)}>{t.keep}</Button>
            <Button variant="solid" onClick={close}>
              {t.discardConfirm}
            </Button>
          </>
        }
      >
        {title.trim() || fallback || t.newProject}
      </Dialog>
    </>
  );
}
