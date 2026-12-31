import type { ProjectId, QuestionId } from "@eevee/protocol";
import { useLocale } from "../i18n.ts";
import type { ProjectsSnapshot } from "../store/projects-store.ts";

const labels = {
  "zh-CN": {
    board: "黑板",
    file: "文件",
    fileTree: "文件树",
    ticket: "工单",
    history: "对话历史",
    tasks: "任务",
    settings: "设置",
    chat: "对话",
    work: "工作区",
    navigation: "切换视图",
    switchProject: "切换项目",
    pending: (count: number) => `待答 ${count}`,
    failedProjects: (count: number) => `失败 ${count}`,
    attention: (count: number) => `待处理 ${count}`,
    routerFailure: "Router 失败",
    newProject: "新建项目",
    create: "创建项目",
    projectName: "项目名称",
    instructions: "项目说明",
    untitled: "Untitled project",
    projectFiles: "项目文件",
    cancel: "取消",
    createFail: "无法创建项目",
    created: "项目已创建",
    open: "打开",
    more: "说明与环境变量",
    projects: "项目",
    empty: "创建第一个项目",
    intro: "选择工作目录，让 Router 与你一起阅读文件、处理工单。",
    unknown: "项目已删除或不存在",
    unreadable: "无法读取项目。请备份 Eevee 数据目录并检查 Engine 日志。",
    loadFailed: "无法加载项目",
    streamError: "实时同步已中断",
    streamImpact: "自动重连期间，项目列表、未读和待答状态可能滞后；恢复连接后会自动刷新。",
    refreshList: "刷新列表",
    retry: "重试",
    back: "返回项目",
    model: "配置模型",
    provider: "连接供应商",
    readyFail: "无法检查模型配置",
    review: "请检查配置",
    discard: "放弃未保存的项目？",
    discardConfirm: "放弃",
    keep: "继续编辑",
    commands: "命令面板",
    dark: "切换深色",
    light: "切换浅色",
    tabs: "打开的标签",
    moreTabs: "更多标签",
    close: "关闭",
    reopen: "重新打开",
    sidebar: "文件栏",
    chatPanel: "对话栏",
    showSidebar: "展开文件栏",
    hideSidebar: "收起文件栏",
    showChat: "展开对话栏",
    resize: "左右方向键调宽，双击复位",
    failed: "无法显示此内容",
  },
  en: {
    board: "Board",
    file: "Files",
    fileTree: "File tree",
    ticket: "Ticket",
    history: "Chat history",
    tasks: "Tasks",
    settings: "Settings",
    chat: "Chat",
    work: "Workspace",
    navigation: "Switch view",
    switchProject: "Switch project",
    pending: (count: number) => `${count} ${count === 1 ? "question" : "questions"}`,
    failedProjects: (count: number) => `${count} failed`,
    attention: (count: number) => `Review ${count}`,
    routerFailure: "Router failed",
    newProject: "New project",
    create: "Create project",
    projectName: "Project name",
    instructions: "Project instructions",
    untitled: "Untitled project",
    projectFiles: "Project files",
    cancel: "Cancel",
    createFail: "Could not create project",
    created: "Project created",
    open: "Open",
    more: "Instructions and environment variables",
    projects: "Projects",
    empty: "Create your first project",
    intro: "Choose a working directory to read files and manage tickets with Router.",
    unknown: "Project deleted or not found",
    unreadable:
      "Could not read project data. Back up the Eevee data folder and check the Engine log.",
    loadFailed: "Could not load projects",
    streamError: "Live sync interrupted",
    streamImpact:
      "Reconnecting automatically. Project list, unread and question states may lag until sync resumes.",
    refreshList: "Refresh list",
    retry: "Retry",
    back: "Back to projects",
    model: "Configure models",
    provider: "Connect a provider",
    readyFail: "Could not check model setup",
    review: "Review settings",
    discard: "Discard unsaved project?",
    discardConfirm: "Discard",
    keep: "Keep editing",
    commands: "Command palette",
    dark: "Switch to dark",
    light: "Switch to light",
    tabs: "Open tabs",
    moreTabs: "More tabs",
    close: "Close",
    reopen: "Reopen",
    sidebar: "Files panel",
    chatPanel: "Chat panel",
    showSidebar: "Show files",
    hideSidebar: "Hide files",
    showChat: "Show chat",
    resize: "Use arrow keys to resize; double-click to reset",
    failed: "Could not display this content",
  },
};
export type Labels = typeof labels.en;
export const useLabels = () => labels[useLocale()];

type ProjectAlert = { projectId: ProjectId; title: string } & (
  | { kind: "question"; count: number; questionId?: QuestionId }
  | { kind: "failure" }
);

export function projectAlerts(
  state: ProjectsSnapshot,
  current?: ProjectId,
  includeCurrent = false,
) {
  const alerts: ProjectAlert[] = [];
  let pending = 0;
  let failures = 0;
  if (state.error === undefined && state.streamError === undefined) {
    for (const { id, title } of state.projects) {
      if ((!includeCurrent && id === current) || state.unreadable.includes(id)) continue;
      const summary = state.summaries[id];
      if (!summary || summary.projectId !== id) continue;
      if (summary.pendingQuestionCount > 0) {
        pending += summary.pendingQuestionCount;
        alerts.push({
          kind: "question",
          projectId: id,
          count: summary.pendingQuestionCount,
          questionId: summary.latestQuestion?.id,
          title,
        });
      }
      if (summary.routerActivity === "failed") {
        failures++;
        alerts.push({ kind: "failure", projectId: id, title });
      }
    }
  }
  return { alerts, pending, failures };
}
