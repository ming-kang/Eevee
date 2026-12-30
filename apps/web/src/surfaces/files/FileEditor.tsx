import { EeveeApiError, isApiError } from "@eevee/protocol/client";
import { Copy } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { Button, Dialog, ErrorBanner, IconButton, pushToast, Spinner } from "../../ui/index.ts";
import { DocumentPath } from "./DocumentPath.tsx";
import { type DocumentId, type Draft, edits, useFileDraft } from "./drafts.ts";
import { copy, rawPath } from "./file-actions.tsx";
import { useLabels } from "./labels.ts";
import { readText, tooLarge } from "./text.ts";

const Editor = lazy(() => import("./Editor.tsx"));
const CodeReader = lazy(() => import("./CodeReader.tsx"));
export function FileEditor({
  id,
  initial,
  binding,
  pulse,
  line,
  close,
  refresh,
}: {
  id: DocumentId;
  initial: Draft;
  binding?: number;
  pulse: number;
  line?: string;
  close: () => void;
  refresh: () => void;
}) {
  const t = useLabels();
  const { projectId, path, workspace } = id;
  const { draft, saving, failed } = useFileDraft(id);
  const [restored] = useState(() => !!draft);
  useEffect(() => {
    if (restored && !draft) close();
  }, [restored, draft, close]);
  const [dialog, setDialog] = useState<"discard" | "compare">();
  const [issue, setIssue] = useState<unknown>();
  const discardCancelRef = useRef<HTMLButtonElement>(null);
  const compareKeepRef = useRef<HTMLButtonElement>(null);
  const text = draft?.text ?? initial.text;
  const oversized = tooLarge(text);
  const detached = binding !== initial.binding || isApiError(issue, "revision_conflict");
  const url = rawPath(projectId, id);
  const disk = useQuery(
    `${url}/${dialog === "compare" ? "compare" : pulse}`,
    !detached && (restored || pulse > 0 || dialog === "compare"),
    (signal) => readText(url, signal),
  );
  const snapshot = disk.data;
  const checked =
    snapshot && !snapshot.encoding && snapshot.mtimeMs !== undefined && snapshot.sha256
      ? { mtimeMs: snapshot.mtimeMs, sha256: snapshot.sha256 }
      : undefined;
  const conflict =
    isApiError(issue, "file_conflict") ||
    (issue instanceof EeveeApiError && issue.status === 409 && !detached) ||
    (checked && (initial.mtimeMs !== checked.mtimeMs || initial.sha256 !== checked.sha256));
  function discard() {
    if (saving) return;
    edits.update(id);
    close();
  }
  async function save(compared?: typeof checked) {
    if (!draft || saving || oversized || detached || (conflict && !compared)) return;
    try {
      const saved = await edits.save(id, draft, () =>
        client.writeWorkspaceFile(projectId, { workspace, path }, draft.text, {
          binding: draft.binding,
          expectedMtime: compared?.mtimeMs ?? draft.mtimeMs,
          expectedSha256: compared?.sha256 ?? draft.sha256,
        }),
      );
      if (saved) {
        refresh();
        close();
        pushToast({ title: t.saved, detail: path, tone: "success" });
      }
    } catch (error) {
      setIssue(error);
      setDialog(undefined);
    }
  }
  return (
    <>
      <div className="fp-toolbar">
        <DocumentPath id={id} />
        <IconButton title={t.copyContent} size="sm" onClick={() => void copy(t, text)}>
          <Copy size={15} />
        </IconButton>
        <Button
          size="sm"
          disabled={saving}
          onClick={() => (draft ? setDialog("discard") : close())}
        >
          {t.cancel}
        </Button>
        <Button
          variant="solid"
          size="sm"
          loading={saving}
          disabled={detached || !draft || oversized || conflict}
          onClick={() => void save()}
        >
          {t.save}
        </Button>
      </div>
      {restored && !conflict && !detached && (
        <div className="fp-notice" role="status">
          {t.restored}
        </div>
      )}
      {failed && <ErrorBanner error={t.storageError} />}
      {oversized && <ErrorBanner error={t.oversized} />}
      {detached ? (
        <ErrorBanner error={t.detached} />
      ) : conflict ? (
        <div className="fp-notice" role="alert">
          <span>{t.conflict}</span>
          <Button size="sm" onClick={() => setDialog("compare")}>
            {t.compare}
          </Button>
          <Button size="sm" onClick={() => setDialog("discard")}>
            {t.reload}
          </Button>
        </div>
      ) : issue !== undefined ? (
        <ErrorBanner title={t.saveError} error={issue} />
      ) : null}
      {disk.error !== undefined && dialog !== "compare" && (
        <ErrorBanner error={disk.error} onRetry={disk.refresh} />
      )}
      <Suspense fallback={<Spinner />}>
        <Editor
          path={path}
          text={text}
          disabled={saving}
          line={line}
          change={(next) => {
            edits.update(
              id,
              !restored && next === initial.text ? undefined : { ...initial, text: next },
            );
          }}
          save={() => void save()}
        />
      </Suspense>
      <Dialog
        danger
        open={dialog === "discard"}
        initialFocusRef={discardCancelRef}
        title={t.confirm}
        width="sm"
        onClose={() => setDialog(undefined)}
        footer={
          <>
            <Button ref={discardCancelRef} onClick={() => setDialog(undefined)}>
              {t.keep}
            </Button>
            <Button danger variant="solid" onClick={discard}>
              {t.discard}
            </Button>
          </>
        }
      >
        <p>{path}</p>
      </Dialog>
      <Dialog
        open={dialog === "compare"}
        initialFocusRef={compareKeepRef}
        title={`${t.disk} → ${t.mine}`}
        width="lg"
        className="fp-comparison"
        onClose={() => setDialog(undefined)}
        footer={
          <>
            <Button ref={compareKeepRef} disabled={saving} onClick={() => setDialog(undefined)}>
              {t.keep}
            </Button>
            <Button disabled={saving} onClick={() => setDialog("discard")}>
              {t.reload}
            </Button>
            <Button
              danger
              variant="outline"
              loading={saving}
              disabled={oversized || detached || !draft || disk.loading || !checked}
              onClick={() => checked && void save(checked)}
            >
              {t.overwrite}
            </Button>
          </>
        }
      >
        {disk.error !== undefined ? (
          <ErrorBanner error={disk.error} onRetry={disk.refresh} />
        ) : disk.loading ? (
          <Spinner />
        ) : disk.data && !disk.data.encoding ? (
          <Suspense fallback={<Spinner />}>
            <CodeReader
              projectId={projectId}
              file={id}
              options={{ wrap: true, split: false, expand: false }}
              readOnly
              diff={{
                workspace,
                relPath: path,
                status: "M",
                oldContent: disk.data.text,
                newContent: text,
                diff: "",
                binary: false,
                truncated: false,
              }}
            />
          </Suspense>
        ) : (
          <ErrorBanner error={t.unsupported} />
        )}
      </Dialog>
    </>
  );
}
