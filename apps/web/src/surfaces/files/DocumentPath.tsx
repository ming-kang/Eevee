import { LocateFixed } from "lucide-react";
import { runAction } from "../../lib/workbench-actions.ts";
import { Button } from "../../ui/index.ts";
import type { DocumentId } from "./drafts.ts";
import { useLabels } from "./labels.ts";
import { revealFile } from "./workspace.ts";

export function DocumentPath({ id }: { id: DocumentId }) {
  const t = useLabels();
  const nameIndex = id.path.lastIndexOf("/") + 1;
  return (
    <Button
      size="sm"
      className="fp-path"
      title={`${t.reveal} · ${id.path}`}
      onClick={() => {
        runAction("show-sidebar");
        revealFile(id);
      }}
    >
      <LocateFixed size={15} />
      <span dir="rtl">
        <bdi dir="ltr">{id.path.slice(0, nameIndex)}</bdi>
      </span>
      <span>{id.path.slice(nameIndex)}</span>
    </Button>
  );
}
