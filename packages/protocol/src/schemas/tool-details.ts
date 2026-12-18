import type { BackgroundTaskId } from "../ids.ts";
import type { TaskShell } from "./common.ts";
import type { RouterQuestion } from "./question.ts";

export type GrepMatchDetail = {
  file: string;
  line: number;
  text: string;
  context?: boolean;
};

export type GrepToolDetails = {
  kind: "grep";
  matches: GrepMatchDetail[];
  truncated?: boolean;
  matchLimitReached?: number;
  linesTruncated?: boolean;
};

export type ShellToolDetails = {
  kind: "shell";
  shell: TaskShell;
  command: string;
  cwd?: string;
  exitCode?: number;
  timedOut?: boolean;
  aborted?: boolean;
  backgrounded?: boolean;
  taskId?: BackgroundTaskId;
  spillPath?: string;
  truncated?: boolean;
};

export type AskUserToolDetails = {
  kind: "ask_user";
  item: RouterQuestion;
};
