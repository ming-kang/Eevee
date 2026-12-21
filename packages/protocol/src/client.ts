import { createScopedMcpClient, type ScopedMcpClient } from "./client/mcp.ts";
import { createNotesClient } from "./client/notes.ts";
import { createProjectsClient } from "./client/projects.ts";
import { createProvidersClient } from "./client/providers.ts";
import { createQuestionClient } from "./client/question.ts";
import { createRouterClient } from "./client/router.ts";
import { createSettingsClient } from "./client/settings.ts";
import { createScopedSkillsClient } from "./client/skills.ts";
import { createTasksClient } from "./client/tasks.ts";
import { createTicketsClient } from "./client/tickets.ts";
import { type EeveeClientOptions, HttpTransport } from "./client/transport.ts";
import type { ProjectId } from "./ids.ts";
import {
  type McpStateResponse,
  McpStateResponseSchema,
  type ProjectMcpStateResponse,
  ProjectMcpStateResponseSchema,
} from "./schemas/mcp.ts";

export type { ConversationStreamEvent, ListEntriesOptions } from "./client/conversation-stream.ts";
export type { ProjectEventsStreamEvent, ProjectSummariesStreamEvent } from "./client/projects.ts";
export type { LoginStreamEvent } from "./client/providers.ts";
export type { TaskOwner, TaskStreamEvent } from "./client/tasks.ts";
export { EeveeApiError, HttpTransport } from "./client/transport.ts";

export type EeveeClient = ReturnType<typeof createEeveeClient>;

export function createEeveeClient(options: EeveeClientOptions) {
  const transport = new HttpTransport(options);
  const globalMcp = createScopedMcpClient(transport, McpStateResponseSchema);
  const globalSkills = createScopedSkillsClient(transport);

  function mcp(projectId?: undefined): ScopedMcpClient<McpStateResponse>;
  function mcp(projectId: ProjectId): ScopedMcpClient<ProjectMcpStateResponse>;
  function mcp(projectId?: ProjectId): ScopedMcpClient;
  function mcp(projectId?: ProjectId): ScopedMcpClient {
    return projectId === undefined
      ? globalMcp
      : createScopedMcpClient(transport, ProjectMcpStateResponseSchema, projectId);
  }

  return {
    ...createSettingsClient(transport),
    ...createProjectsClient(transport),
    ...createRouterClient(transport),
    ...createNotesClient(transport),
    ...createTicketsClient(transport),
    ...createTasksClient(transport),
    ...createQuestionClient(transport),
    ...createProvidersClient(transport),
    mcp,
    skills: (projectId?: ProjectId) =>
      projectId === undefined ? globalSkills : createScopedSkillsClient(transport, projectId),
  };
}
