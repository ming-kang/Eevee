import type { OAuthCallbackPage } from "@earendil-works/pi-mcp/oauth";

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);

export function renderSignInPage(page: OAuthCallbackPage): string {
  const [zh, en] = page.ok
    ? [
        "授权完成，请回到 Eevee。这个页面可以关闭了。",
        "Authorized. Return to Eevee; you can close this page.",
      ]
    : [
        "登录没有完成，请回到 Eevee 重试。",
        "Sign-in didn’t finish. Return to Eevee and try again.",
      ];
  const reason = page.ok ? "" : (page.details ?? page.message);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Eevee</title>
<style>
:root { color-scheme: light dark; font: 1rem/1.6 system-ui, sans-serif; }
body { display: grid; min-height: 100dvh; margin: 0; place-content: center; padding: 1.5rem; box-sizing: border-box; text-align: center; }
p { margin: 0.25rem 0; }
[lang="en"], pre { opacity: 0.7; }
pre { margin-top: 1rem; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
</head>
<body>
<main>
<p>${zh}</p>
<p lang="en">${en}</p>
${reason && `<pre>${escapeHtml(reason)}</pre>`}
</main>
</body>
</html>
`;
}
