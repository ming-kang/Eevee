import type { ProjectId } from "@eevee/protocol";
import type { ReactNode } from "react";

export type SurfaceProps = { active: boolean };
export type TasksHeaderButtonProps = { projectId: ProjectId };
export type ComposerProps = SurfaceProps & { projectId: ProjectId };

export type Surface = (props: SurfaceProps) => ReactNode;
export type SurfaceContracts = Record<
  | "BoardSurface"
  | "TicketSurface"
  | "WorkersPanel"
  | "WorkerSessionSurface"
  | "TasksSurface"
  | "ChatPanel"
  | "FilesTreePanel"
  | "FileSurface"
  | "HistorySurface"
  | "SettingsSurface",
  Surface
> & {
  TasksHeaderButton: (props: TasksHeaderButtonProps) => ReactNode;
  Composer: (props: ComposerProps) => ReactNode;
  GlobalOverlays: () => ReactNode;
};
