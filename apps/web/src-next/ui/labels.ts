import { useLocale } from "../i18n.ts";

const labels = {
  "zh-CN": {
    close: "关闭",
    loading: "加载中",
    retry: "重试",
    error: "出错了",
    actions: "更多操作",
  },
  en: {
    close: "Close",
    loading: "Loading",
    retry: "Retry",
    error: "Something went wrong",
    actions: "More actions",
  },
};

export function useUiLabels() {
  return labels[useLocale()];
}
