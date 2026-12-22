import { mimeForFilename } from "@eevee/protocol";
import {
  File,
  FileCode,
  FileDiff,
  FileImage,
  FileMusic,
  FilePlay,
  FileSpreadsheet,
  FileText,
} from "lucide-react";
import { previewKind } from "./preview.ts";

export function FileIcon({ path, diff }: { path: string; diff?: true }) {
  if (diff) return <FileDiff aria-hidden="true" />;
  switch (previewKind(mimeForFilename(path))) {
    case "image":
      return <FileImage aria-hidden="true" />;
    case "table":
    case "spreadsheet":
      return <FileSpreadsheet aria-hidden="true" />;
    case "audio":
      return <FileMusic aria-hidden="true" />;
    case "video":
      return <FilePlay aria-hidden="true" />;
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
