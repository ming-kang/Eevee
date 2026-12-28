import { configuredWorkerProfiles, type WorkerModels, type WorkerProfile } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";

export function resolveWorkerProfile(
  workers: WorkerModels | undefined,
  requested: WorkerProfile | undefined,
) {
  const profiles = configuredWorkerProfiles(workers);
  if (profiles.length === 0) {
    throw new ProjectError(
      "model_unconfigured",
      "No Worker profile has a model. Ask the user to choose one in Settings → Models.",
      { params: { role: "Worker" } },
    );
  }
  const profile = profiles.find(({ id }) => id === requested);
  if (!profile) {
    const problem = requested
      ? `Worker profile "${requested}" has no model.`
      : "Choose a Worker profile.";
    throw new ProjectError(
      "invalid_request",
      `${problem} Available profiles: ${profiles.map(({ id }) => id).join(", ")}.`,
    );
  }
  return profile;
}
