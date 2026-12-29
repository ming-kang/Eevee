import { EeveeApiError, isApiError } from "@eevee/protocol/client";
import { Copy } from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";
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
  const [dialog, setDialog] = useState<"discard" | "compare">();
  const [issue, setIssue] = useState<unknown>();
  const discardCancelRef = useRef<HTMLButtonElement>(null);
  const compareKeepRef = useRef<HTMLButtonElement>(null);
  const text = draft?.text ?? initial.text;
  const oversized = tooLarge(text);
  const detached = binding !== initial.binding || isApiError(issue, "revision_conflict");
  const url = rawPath(projectId, id);
  const disk = useQuery(
    `${url}/${pulse}/${dialog === "compare"}`,
    !detached && (restored || pulse > 0 || dialog === "compare"),
    (signal) => readText(url, signal),
  );
  const conflict =
    isApiError(issue, "file_conflict") ||
    (issue instanceof EeveeApiError && issue.status === 409 && !detached) ||
    (disk.data?.mtimeMs !== undefined && initial.mtimeMs !== disk.data.mtimeMs);
  function discard() {
    if (saving) return;
    edits.update(id);
    close();
  }
  async function save(checkedMtime?: number) {
    if (!draft || saving || oversized || detached || (conflict && checkedMtime === undefined))
      return;
    try {
      const saved = await edits.save(id, draft, () =>
        client.writeWorkspaceFile(projectId, { workspace, path }, draft.text, {
          binding: draft.binding,
          expectedMtime: checkedMtime ?? draft.mtimeMs,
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
              disabled={
                oversized ||
                detached ||
                !draft ||
                disk.loading ||
                !!disk.data?.encoding ||
                disk.data?.mtimeMs === undefined
              }
              onClick={() => void save(disk.data?.mtimeMs)}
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
