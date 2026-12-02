export { extractText } from "./transcript/content.ts";
export {
  closedWorkedItems,
  countWork,
  editSummary,
  foldTurns,
  hasWorkError,
  isWorkItem,
  workedWorkItems,
} from "./transcript/fold.ts";
export {
  activitySummary,
  buildDisplayItems,
  formatToolLabel,
  lastContextUsage,
  toolActivity,
} from "./transcript/reduce.ts";
export { findMatches, itemSearchText, outlineEntries } from "./transcript/search.ts";
export type {
  ActivityCount,
  ActivityKind,
  AssistantMeta,
  ContextUsage,
  DiffLine,
  DispatchAction,
  DisplayItem,
  EditSummary,
  FindMatch,
  NoticeInfo,
  OutlineEntry,
  OutlineSection,
  ToolDiagnosticItem,
  ToolStep,
  UserFilePart,
  UserImagePart,
  VisualStage,
} from "./transcript/types.ts";
