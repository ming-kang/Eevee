import { assetUrl, type MessageAttachment, type ProjectId } from "@eevee/protocol";
import { FileText } from "lucide-react";
import { navigate } from "../router-store.ts";
import { Button } from "../ui/index.ts";

export function FileChip({
  projectId,
  file,
  className,
}: {
  className: string;
  projectId: ProjectId;
  file: MessageAttachment;
}) {
  const content = (
    <>
      <FileText size={14} aria-hidden="true" />
      <span>{file.name ?? (file.kind === "workspace" && file.path.split("/").at(-1))}</span>
    </>
  );
  switch (file.kind) {
    case "asset":
      return (
        <a className={className} href={assetUrl(projectId, file.assetId)} download={file.name}>
          {content}
        </a>
      );
    case "local":
      return (
        <span className={className} title={file.path}>
          {content}
        </span>
      );
    case "workspace":
      return (
        <Button
          size="sm"
          className={className}
          title={file.path}
          onClick={() => navigate({ projectId, view: "file", ws: file.workspace, path: file.path })}
        >
          {content}
        </Button>
      );
  }
}
