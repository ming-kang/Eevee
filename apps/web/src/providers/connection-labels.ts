import { useLocale } from "../i18n.ts";

const labels = {
  "zh-CN": {
    name: "名称",
    saved: "供应商已保存",
    preview: "请求预览",
    example: "请求示例",
    defaultExample: "默认请求示例",
    dynamic: "请求地址由模型或运行环境决定。",
    optional: "可稍后设置",
    manual: "手动添加模型",
    only: "仅保存连接",
    create: "接入并添加",
    change: "更改请求地址？",
    retry: "检查 BaseURL 和认证后重试，或手动添加模型。",
  },
  en: {
    name: "Name",
    saved: "Provider saved",
    preview: "Request preview",
    example: "Example request",
    defaultExample: "Default request example",
    dynamic: "The model or runtime determines the request URL.",
    optional: "Can be set later",
    manual: "Add model manually",
    only: "Save connection only",
    create: "Connect and add",
    change: "Change request URL?",
    retry: "Check the BaseURL and credentials, then retry or add a model manually.",
  },
};

export const useConnectionLabels = () => labels[useLocale()];
