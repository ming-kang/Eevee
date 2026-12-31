import { projectFileRoots } from "@eevee/protocol";
import { LocateFixed } from "lucide-react";
import { runAction } from "../../lib/workbench-actions.ts";
import { rootLabels, rootPrefix } from "../../lib/workspace-labels.ts";
import { useProjects } from "../../store/projects-store.ts";
import { Button } from "../../ui/index.ts";
import type { DocumentId } from "./drafts.ts";
import { useLabels } from "./labels.ts";
import { revealFile } from "./workspace.ts";

export function DocumentPath({ id }: { id: DocumentId }) {
  const t = useLabels();
  const project = useProjects().projects.find((item) => item.id === id.projectId);
  const roots = project ? projectFileRoots(project) : undefined;
  const prefix = rootPrefix(
    roots && roots.length > 1 ? rootLabels(roots, t.projectFiles).get(id.workspace) : undefined,
  );
  const path = prefix + id.path;
  const nameIndex = id.path.lastIndexOf("/") + 1;
  const filename = id.path.slice(nameIndex);
  const dot = filename.lastIndexOf(".");
  const suffix = dot > 0 && filename.length - dot <= 10 ? filename.slice(dot) : "";
  return (
    <Button
      size="sm"
      className="fp-path"
      title={`${t.reveal} · ${path}`}
      aria-label={`${t.reveal} · ${path}`}
      onClick={() => {
        runAction("show-sidebar");
        revealFile(id);
      }}
    >
      <LocateFixed size={15} />
      {prefix && <span className="fp-root">{prefix}</span>}
      {nameIndex > 0 && (
        <span className="fp-folder" dir="rtl">
          <bdi dir="ltr">{id.path.slice(0, nameIndex)}</bdi>
        </span>
      )}
      <span className="fp-name">{suffix ? filename.slice(0, dot) : filename}</span>
      {suffix && <span className="fp-suffix">{suffix}</span>}
    </Button>
  );
}
