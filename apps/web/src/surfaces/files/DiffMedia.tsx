import { API_PREFIX, type WorkspaceGitDiffResponse } from "@eevee/protocol";
import { useState } from "react";
import type { DocumentId } from "./drafts.ts";
import { rawPath } from "./file-actions.tsx";
import { useLabels } from "./labels.ts";

function Version({ src, label }: { src: string; label: string }) {
  const t = useLabels();
  const [failed, setFailed] = useState(false);
  return (
    <figure>
      <figcaption>{label}</figcaption>
      {failed ? (
        <p>{t.unsupported}</p>
      ) : (
        <img src={src} alt={label} onError={() => setFailed(true)} />
      )}
    </figure>
  );
}
export function DiffMedia({ id, data }: { id: DocumentId; data: WorkspaceGitDiffResponse }) {
  const t = useLabels();
  const before =
    API_PREFIX +
    rawPath(id.projectId, { workspace: data.workspace, path: data.prevRelPath ?? id.path });
  return (
    <div className="fp-images panel-scroll">
      {data.status !== "A" && data.status !== "U" && (
        <Version label={t.before} src={`${before}&revision=HEAD`} />
      )}
      {data.status !== "D" && (
        <Version label={t.after} src={API_PREFIX + rawPath(id.projectId, id)} />
      )}
    </div>
  );
}
