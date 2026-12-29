import { MessageSquareText, Reply } from "lucide-react";
import { useMemo, useState } from "react";
import { addAnnotation } from "../../composer/draft-actions.ts";
import { usePreviewLabels } from "../../file-preview/labels.ts";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { runAction } from "../../lib/workbench-actions.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { Button, Dialog, ErrorBanner, IconButton } from "../../ui/index.ts";
import { fileThreads, followUp, lineLabel, locatePassage } from "./anchors.ts";
import type { DocumentId } from "./drafts.ts";
import { useLabels } from "./labels.ts";

export function Discussions({ id, text, pulse }: { id: DocumentId; text?: string; pulse: number }) {
  const { projectId, workspace, path } = id;
  const route = useProjectRoute();
  const t = useLabels();
  const preview = usePreviewLabels();
  const [open, setOpen] = useState(false);
  const result = useQuery(`${projectId}/${workspace}/${path}/${pulse}`, true, (signal) =>
    client.listFileThreads(projectId, { workspace, path }, signal),
  );
  const threads = useMemo(
    () => fileThreads(result.data?.exchanges ?? [], { workspace, path }),
    [result.data, path, workspace],
  );
  if (!threads.length && !result.error) return null;
  return (
    <>
      <Button size="sm" title={t.threads} onClick={() => setOpen(true)} className="fp-discussions">
        <MessageSquareText size={15} />
        {threads.length || "!"}
      </Button>
      <Dialog title={t.threads} open={open} onClose={() => setOpen(false)}>
        {result.error !== undefined && (
          <ErrorBanner error={result.error} onRetry={result.refresh} />
        )}
        {threads.map((thread) => {
          const { source, excerpt } = thread;
          const page = !source.revision && !source.diff ? source.page : undefined;
          const lines =
            !source.revision && !source.diff && text !== undefined
              ? locatePassage(text, source, excerpt)
              : source.start
                ? { start: source.start, end: source.end ?? source.start }
                : undefined;
          return (
            <article key={thread.id} className="fp-thread">
              <blockquote>{excerpt || t.whole}</blockquote>
              {excerpt && !lines && !source.page && text !== undefined && (
                <small>{t.unavailable}</small>
              )}
              <p>{thread.question}</p>
              {thread.answer && <p>{thread.answer}</p>}
              <div>
                {(page || lines) && (
                  <Button
                    size="sm"
                    onClick={() => {
                      setOpen(false);
                      navigate({
                        ...route,
                        mode: page ? "preview" : source.revision || source.diff ? "diff" : "source",
                        page,
                        line: !page && lines ? lineLabel(lines) : undefined,
                        revision: source.revision,
                      });
                    }}
                  >
                    {t.goLine} · {page ? preview.page(page) : lines && lineLabel(lines)}
                  </Button>
                )}
                <Button
                  size="sm"
                  onClick={() => {
                    setOpen(false);
                    runAction("show-chat");
                    navigate({ ...route, panel: "chat", entry: String(thread.entryId) });
                  }}
                >
                  {t.jump}
                </Button>
                <IconButton
                  title={t.reply}
                  size="sm"
                  onClick={() => {
                    setOpen(false);
                    addAnnotation(projectId, followUp(thread));
                  }}
                >
                  <Reply size={15} />
                </IconButton>
              </div>
            </article>
          );
        })}
      </Dialog>
    </>
  );
}
