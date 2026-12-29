import { type Locale, useLocale } from "../i18n.ts";

const zh = {
  wait: "正在等待授权…",
  cancelled: "未能取消登录",
  cancel: "取消登录",
  close: "关闭",
  failed: "登录失败",
  disconnected: "登录尚未完成，连接已中断。",
  retry: "重新登录",
  submit: "继续",
  copy: "复制代码",
  copied: "已复制",
  copyFailed: "无法复制，请手动复制代码。",
  verify: "打开验证页面",
  enter: "如有提示，请输入代码",
  authorize: "打开授权页面",
  link: "打开链接",
  unsafe: "已拦截不安全的登录链接。请检查服务配置。",
};

const en: typeof zh = {
  wait: "Waiting for authorization…",
  cancelled: "Could not cancel sign-in",
  cancel: "Cancel sign-in",
  close: "Close",
  failed: "Sign-in failed",
  disconnected: "The connection closed before sign-in finished.",
  retry: "Try again",
  submit: "Continue",
  copy: "Copy code",
  copied: "Copied",
  copyFailed: "Could not copy. Copy the code manually.",
  verify: "Open verification page",
  enter: "If prompted, enter this code",
  authorize: "Open authorization page",
  link: "Open link",
  unsafe: "Blocked an unsafe sign-in link. Check the server configuration.",
};

export const useLabels = () => (useLocale() === "zh-CN" ? zh : en);

const messages: [RegExp, string][] = [
  [
    /^Paste the redirect URL if the browser cannot reach the callback/i,
    "若浏览器无法回调，请粘贴跳转后的完整网址。",
  ],
  [/^Paste the code/i, "粘贴登录后显示的代码"],
  [/paste the final redirect URL here:$/i, "或粘贴跳转后的完整网址"],
  [/paste .*:$/i, "或粘贴代码或跳转后的网址"],
  [
    /^(?:Complete|Continue) .*in your browser|^A browser window should open/i,
    "在打开的页面中完成登录",
  ],
  [/^Listening for .*callback/i, "正在等待登录…"],
  [/^(?:Exchanging authorization code|Finishing sign-in)/i, "正在完成登录…"],
  [/^Enabling .*(?:models|access)/i, "正在启用模型…"],
  [/^Select .* login method|^Sign in to .*:$/i, "选择登录方式"],
  [/^Browser login|^Sign in with browser/i, "在此浏览器登录"],
  [/^Copy code login/i, "在其他设备的浏览器中登录，然后复制代码"],
  [/device code/i, "使用设备代码"],
  [/^GitHub Enterprise URL/i, "GitHub Enterprise 地址（留空使用 github.com）"],
  [
    /^Requests on the Google AI Ultra plan/i,
    "Google AI Ultra 请求适用 Google 免费服务条款。Google 可能会记录并审核提示和回复。",
  ],
  [/^Unpaid Services terms/i, "阅读服务条款"],
];

export function loginText(message: string, locale: Locale) {
  if (locale === "en") return message;
  const localized = messages.find(([pattern]) => pattern.test(message));
  return localized?.[1] ?? message.replace(/^Sign in with (.+)$/, "使用 $1 登录");
}
