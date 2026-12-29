import { useLocale } from "../../i18n.ts";

const zh = {
  name: "项目名称",
  required: "请输入项目名称。",
  instructions: "共享指令",
  instructionsNote: "适用于此项目中的 Router 与所有 Worker。",
  envError: "未读取到环境变量。保存其他设置不会改动环境变量。",
  reload: "保存或放弃当前编辑后，可重新加载环境变量。",
  workspace: "确认更改工作区",
  moved: "迁移目录，保留原工作区的链接与讨论：",
  removed: "以下工作区将从项目中移除或被替换。其链接与讨论不会转移到新目录，磁盘文件不变。",
  roots: "保存后的目录（第一项为主目录）：",
  deleteProject: "删除项目",
  deleteWarning:
    "将停止正在进行的工作，永久删除会话、工单、用量和上传文件。未发送草稿和未保存的文件编辑会丢失。工作区原始文件与本地引用文件仍保留在磁盘上。",
  fileCount: "未保存的文件编辑：",
  back: "先返回保存",
  saveFirst: "请先保存或放弃项目设置更改。",
  fileRisk: "工作区变动可能影响未保存的文件编辑。请先保存文件。",
  confirm: "输入项目名称以确认删除",
  uploaded: "上传文件",
  bound: "已发送、排队中或已退回",
  unbound: "未发送",
  download: "下载",
  unknown: "暂时无法确认草稿状态，不能删除。",
  referenced: "草稿或待确认的消息正在使用此文件。",
  deleteFile: "删除上传文件",
  deleteFileWarning: "文件将被永久删除。其他窗口或浏览器中的草稿也可能失去这个文件，无法恢复。",
  deleted: "文件已删除",
};
const en: typeof zh = {
  name: "Project name",
  required: "Enter a project name.",
  instructions: "Shared instructions",
  instructionsNote: "Applies to the Router and all Workers in this project.",
  envError: "Could not load environment variables. Saving other settings keeps them unchanged.",
  reload: "Save or discard these changes to reload environment variables.",
  workspace: "Confirm workspace changes",
  moved: "These workspaces are moving. Their links and discussions will be kept:",
  removed:
    "The following workspaces will be removed or replaced. Links and discussions will not transfer to new folders. Files on disk stay unchanged.",
  roots: "Updated directories (the first is primary):",
  deleteProject: "Delete project",
  deleteWarning:
    "Running work will stop. Conversations, tickets, usage and uploads will be permanently deleted. Unsent drafts and unsaved file edits will be lost. Original workspace files and local references stay on disk.",
  fileCount: "Unsaved files: ",
  back: "Return to save first",
  saveFirst: "Save or discard project changes first.",
  fileRisk: "Workspace changes may affect unsaved file edits. Save those files first.",
  confirm: "Type the project name to confirm deletion",
  uploaded: "Uploaded files",
  bound: "Sent, queued or returned",
  unbound: "Unsent",
  download: "Download",
  unknown: "Deletion blocked until the draft state can be verified.",
  referenced: "A draft or unconfirmed message uses this file.",
  deleteFile: "Delete uploaded file",
  deleteFileWarning:
    "This permanently deletes the file. Drafts in other windows or browsers may also lose this file. This cannot be undone.",
  deleted: "File deleted",
};

const labels = { "zh-CN": zh, en };
export const useProjectLabels = () => labels[useLocale()];
