import { basename } from "node:path";
import {
  type ProjectConfig,
  type ProjectConfigSource,
  type ProjectLimits,
  resolveProjectLimits,
} from "../src/index.ts";

export type TestProjectConfigInput = Omit<ProjectConfig, "title" | "limits"> & {
  readonly title?: string;
  readonly limits?: Partial<ProjectLimits>;
};

export type ProjectConfigCell = ProjectConfigSource & {
  set(next: TestProjectConfigInput): void;
  update(change: (current: ProjectConfig) => TestProjectConfigInput): void;
};

function resolveTestConfig(input: TestProjectConfigInput): ProjectConfig {
  return {
    ...input,
    title: input.title ?? basename(input.workspaces[0]),
    limits: resolveProjectLimits(input.limits ?? {}),
  };
}

export function createProjectConfigCell(initial: TestProjectConfigInput): ProjectConfigCell {
  let current = resolveTestConfig(initial);
  const listeners = new Set<() => void>();
  const set = (next: TestProjectConfigInput): void => {
    current = resolveTestConfig(next);
    for (const listener of [...listeners]) listener();
  };
  return {
    current: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set,
    update: (change) => set(change(current)),
  };
}
