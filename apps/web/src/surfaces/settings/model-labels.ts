import { useLocale } from "../../i18n.ts";

const labels = {
  "zh-CN": {
    role: "角色",
    connect: "接入供应商",
    pick: "选择模型",
    clear: "取消分配",
    setup: "先为 Router 和至少一种 Worker 选择模型。",
    router: "请为 Router 选择模型。",
    worker: "再选至少一种 Worker：Quick、Balanced 或 Precise。",
    unavailable: "请修复不可用的连接，或更换对应模型。",
    unsupported: "—",
    missing: "此供应商没有可用模型。",
    default: "Default",
    save: "保存角色",
    saved: "角色已保存",
  },
  en: {
    role: "Role",
    connect: "Connect provider",
    pick: "Choose model",
    clear: "Unassign",
    setup: "Choose a model for Router and at least one Worker profile.",
    router: "Choose a model for Router.",
    worker: "Choose at least one Worker: Quick, Balanced or Precise.",
    unavailable: "Fix unavailable connections or choose different models.",
    unsupported: "—",
    missing: "No available models for this provider.",
    default: "Default",
    save: "Save roles",
    saved: "Roles saved",
  },
};
export const useModelLabels = () => labels[useLocale()];
