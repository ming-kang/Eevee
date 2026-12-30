import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import type { Plugin } from "vite";

const require = createRequire(import.meta.url);

export function fontStyles(assetUrl: (file: string) => string): string {
  function faces(name: string, stylesheet: string) {
    const path = require.resolve(stylesheet);
    const css = readFileSync(path, "utf8");
    const rules = css.match(/@font-face\s*\{[^}]+\}/g) ?? [];
    return rules.flatMap((rule) => {
      const source = rule.match(/url\(["']?(\.\/[^"')]+\.woff2)/)?.[1];
      if (!source) throw new Error(`Missing WOFF2 in ${stylesheet}`);
      if (name === "Inter" && source !== "./files/inter-latin-wght-normal.woff2") return [];
      const url = assetUrl(resolve(dirname(path), source));
      const features = name === "Maple" ? 'font-feature-settings: "calt" 0, "liga" 0;' : "";
      return rule
        .replace(/font-family:[^;]+;/, `font-family: "Eevee ${name}";${features}`)
        .replace(/src:[^;]+;/, `src: url("${url}") format("woff2");`);
    });
  }

  const [inter] = faces("Inter", "@fontsource-variable/inter/wght.css");
  if (!inter) throw new Error("Missing Inter Latin");
  const latin = inter
    .replace("Eevee Inter", "Eevee Latin")
    .replace(/unicode-range:[^;]+;/, "unicode-range: U+0000-00FF, U+20AC;");
  return [
    inter,
    latin,
    ...faces("Noto", "@fontsource-variable/noto-sans-sc/wght.css"),
    ...faces("WenKai", "@callmebill/lxgw-wenkai-web/lxgwwenkai-regular/result.css"),
    ...faces("Maple", "@automann/maple-mono-cn/regular.css"),
  ].join("\n");
}

export function workbenchFonts(): Plugin {
  return {
    name: "eevee:fonts",
    enforce: "pre",
    transform(css, id) {
      const [path] = id.split("?", 1);
      if (!path?.endsWith("/src/styles/fonts.css")) return;
      const styles = fontStyles((file) => relative(dirname(path), file).replaceAll("\\", "/"));
      return `${css}\n${styles}`;
    },
  };
}
