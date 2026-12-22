import { File, FileCode, FileDiff, FileImage, FileSpreadsheet, FileText } from "lucide-react";
import { mimeForFilename, previewKind } from "./preview.ts";

export function FileIcon({ path, diff }: { path: string; diff?: true }) {
  if (diff) return <FileDiff aria-hidden="true" />;
  switch (previewKind(mimeForFilename(path))) {
    case "image":
      return <FileImage aria-hidden="true" />;
    case "table":
    case "spreadsheet":
      return <FileSpreadsheet aria-hidden="true" />;
    case "pdf":
    case "markdown":
      return <FileText aria-hidden="true" />;
    case "text":
    case "html":
      return <FileCode aria-hidden="true" />;
    default:
      return <File aria-hidden="true" />;
  }
}
