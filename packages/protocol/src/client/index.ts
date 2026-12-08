import {
  type McpStateResponse,
  McpStateResponseSchema,
  type ProjectMcpStateResponse,
  ProjectMcpStateResponseSchema,
} from "../schemas/mcp.ts";
import { createInboxClient, type InboxClient } from "./inbox.ts";
import { createScopedMcpClient, type ScopedMcpClient } from "./mcp.ts";
import { createNotesClient, type NotesClient } from "./notes.ts";
import { createProjectsClient, type ProjectsClient } from "./projects.ts";
import { createProvidersClient, type ProvidersClient } from "./providers.ts";
import { createRouterClient, type RouterClient } from "./router.ts";
import { createSettingsClient, type SettingsClient } from "./settings.ts";
import { createScopedSkillsClient, type ScopedSkillsClient } from "./skills.ts";
import { createTicketsClient, type TicketsClient } from "./tickets.ts";
import { type EeveeClientOptions, HttpTransport } from "./transport.ts";
import { createWorkersClient, type WorkersClient } from "./workers.ts";

export type {
  ConversationStreamEvent,
  ListEntriesOptions,
  StreamConversationOptions,
} from "./conversation-stream.ts";
export { createInboxClient, type InboxClient } from "./inbox.ts";
export {
  createScopedMcpClient,
  type ScopedMcpClient,
} from "./mcp.ts";
export { createNotesClient, type NotesClient } from "./notes.ts";
export {
  createProjectsClient,
  type ListProjectFilesOptions,
  type ListProjectFileTreeOptions,
  type ProjectStateStreamEvent,
  type ProjectSummariesStreamEvent,
  type ProjectsClient,
  type StreamProjectStateOptions,
  type StreamProjectSummariesOptions,
} from "./projects.ts";
export {
  createProvidersClient,
  type ListModelsOptions,
  type LoginStreamEvent,
  type ProvidersClient,
  type StreamLoginOptions,
} from "./providers.ts";
export { createRouterClient, type RouterClient } from "./router.ts";
export {
  createSettingsClient,
  type ExportConfigOptions,
  type SettingsClient,
} from "./settings.ts";
export { createScopedSkillsClient, type ScopedSkillsClient } from "./skills.ts";
export { createTicketsClient, type TicketsClient } from "./tickets.ts";
export {
  buildQuery,
  EeveeApiError,
  type EeveeClientOptions,
  HttpTransport,
  parseJsonString,
  type SseRequestOptions,
} from "./transport.ts";
export {
  createWorkersClient,
  type ListTasksOptions,
  type ReadTaskOptions,
  type StreamTaskOptions,
  type TaskStreamEvent,
  type WorkersClient,
} from "./workers.ts";

export type GlobalSkillsFlatMethods = {
  readonly listSkills: ScopedSkillsClient["list"];
  readonly putSkillsPolicy: ScopedSkillsClient["putPolicy"];
};

export type GlobalMcpFlatMethods = {
  readonly getMcpState: ScopedMcpClient<McpStateResponse>["getState"];
  readonly putMcpConfig: ScopedMcpClient<McpStateResponse>["putConfig"];
  readonly upsertMcpServer: ScopedMcpClient<McpStateResponse>["upsertServer"];
  readonly deleteMcpServer: ScopedMcpClient<McpStateResponse>["deleteServer"];
  readonly reconnectMcp: ScopedMcpClient<McpStateResponse>["reconnect"];
  readonly getMcpLogs: ScopedMcpClient<McpStateResponse>["getLogs"];
};

export type ScopedMcpAccessor = {
  (projectId?: undefined): ScopedMcpClient<McpStateResponse>;
  (projectId: string): ScopedMcpClient<ProjectMcpStateResponse>;
  (projectId?: string): ScopedMcpClient<McpStateResponse | ProjectMcpStateResponse>;
};

export type EeveeClient = SettingsClient &
  ProjectsClient &
  RouterClient &
  NotesClient &
  TicketsClient &
  WorkersClient &
  InboxClient &
  ProvidersClient &
  GlobalSkillsFlatMethods &
  GlobalMcpFlatMethods & {
    readonly mcp: ScopedMcpAccessor;
    readonly skills: (projectId?: string) => ScopedSkillsClient;
  };

export type EeveeClientConstructor = new (options: EeveeClientOptions) => EeveeClient;

export function createEeveeClient(options: EeveeClientOptions): EeveeClient {
  const transport = new HttpTransport(options);
  const settings = createSettingsClient(transport);
  const projects = createProjectsClient(transport);
  const router = createRouterClient(transport);
  const workers = createWorkersClient(transport);
  const inbox = createInboxClient(transport);
  const providers = createProvidersClient(transport);
  const globalMcp = createScopedMcpClient<McpStateResponse>(transport, McpStateResponseSchema);
  const globalSkills = createScopedSkillsClient(transport);

  function mcp(projectId?: undefined): ScopedMcpClient<McpStateResponse>;
  function mcp(projectId: string): ScopedMcpClient<ProjectMcpStateResponse>;
  function mcp(projectId?: string): ScopedMcpClient<McpStateResponse | ProjectMcpStateResponse>;
  function mcp(projectId?: string): ScopedMcpClient<McpStateResponse | ProjectMcpStateResponse> {
    return projectId === undefined
      ? globalMcp
      : createScopedMcpClient<ProjectMcpStateResponse>(
          transport,
          ProjectMcpStateResponseSchema,
          projectId,
        );
  }

  const skills = (projectId?: string): ScopedSkillsClient =>
    projectId === undefined ? globalSkills : createScopedSkillsClient(transport, projectId);

  const flatSkills: GlobalSkillsFlatMethods = {
    listSkills: globalSkills.list,
    putSkillsPolicy: globalSkills.putPolicy,
  };
  const flatMcp: GlobalMcpFlatMethods = {
    getMcpState: globalMcp.getState,
    putMcpConfig: globalMcp.putConfig,
    upsertMcpServer: globalMcp.upsertServer,
    deleteMcpServer: globalMcp.deleteServer,
    reconnectMcp: globalMcp.reconnect,
    getMcpLogs: globalMcp.getLogs,
  };

  return {
    ...settings,
    ...projects,
    ...router,
    ...createNotesClient(transport),
    ...createTicketsClient(transport),
    ...workers,
    ...inbox,
    ...providers,
    ...flatSkills,
    ...flatMcp,
    mcp,
    skills,
  };
}

class EeveeClientImpl {
  constructor(options: EeveeClientOptions) {
    Object.assign(this, createEeveeClient(options));
  }
}

export const EeveeClient: EeveeClientConstructor = EeveeClientImpl as EeveeClientConstructor;
