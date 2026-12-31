import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { labels as commandLabels } from "../shell-overlays/labels.ts";
import { THEME_PRESETS } from "../store/settings-store.ts";
import { labels as settingsLabels } from "../surfaces/settings/labels.ts";

function parseRules(css: string) {
  const rules: { selector: string; body: string }[] = [];
  let index = 0;
  while (index < css.length) {
    const open = css.indexOf("{", index);
    if (open === -1) break;
    const selector = css.slice(index, open).trim();
    let depth = 1;
    let cursor = open + 1;
    while (cursor < css.length && depth > 0) {
      if (css[cursor] === "{") depth++;
      else if (css[cursor] === "}") depth--;
      cursor++;
    }
    const body = css.slice(open + 1, cursor - 1);
    if (!selector.startsWith("@media")) {
      if (selector.startsWith("@")) rules.push(...parseRules(body));
      else if (selector) rules.push({ selector, body });
    }
    index = cursor;
  }
  return rules;
}

function declarations(body: string) {
  const out: Record<string, string> = {};
  for (const part of body.split(";")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    out[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
  }
  return out;
}

function resolveTokens(map: Record<string, string>, key: string, seen = new Set<string>()): string {
  const raw = map[key];
  assert(raw !== undefined, `missing token ${key}`);
  assert(!seen.has(key), `cyclic token ${key}`);
  const next = new Set(seen).add(key);
  return raw.replace(/var\((--[\w-]+)\)/g, (_m, ref: string) => resolveTokens(map, ref, next));
}

function themeTokens(preset: string, scheme: "light" | "dark") {
  const rules = parseRules(readFileSync(join(import.meta.dirname, "tokens.css"), "utf8"));
  const selectors = [
    ":root",
    ...(scheme === "dark" ? [':root[data-theme="dark"]'] : []),
    ...(preset === "paper" ? [] : [`:root[data-theme-preset="${preset}"]`]),
    ...(preset !== "paper" && scheme === "dark"
      ? [`:root[data-theme-preset="${preset}"][data-theme="dark"]`]
      : []),
  ];
  const map: Record<string, string> = {};
  for (const selector of selectors) {
    for (const rule of rules) {
      if (rule.selector === selector) Object.assign(map, declarations(rule.body));
    }
  }
  return (key: string) => resolveTokens(map, `--${key}`);
}

function channelLum(value: number) {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string) {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
  assert.match(full, /^[\da-f]{6}$/i, `expected hex color, got ${hex}`);
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  return 0.2126 * channelLum(r) + 0.7152 * channelLum(g) + 0.0722 * channelLum(b);
}

function contrast(a: string, b: string) {
  const hi = Math.max(luminance(a), luminance(b));
  const lo = Math.min(luminance(a), luminance(b));
  return (hi + 0.05) / (lo + 0.05);
}

test("button active styles are deduplicated and keep danger text semantics", () => {
  const css = readFileSync(join(import.meta.dirname, "ui.css"), "utf8");
  assert.equal(css.match(/\.ui-button:enabled:active\s*\{/g)?.length ?? 0, 0);
  const colorRule =
    css.match(/\.ui-button[^{]*:active[^{]*\{\s*color:\s*var\(--text-primary\);[^}]*\}/g) ?? [];
  assert(colorRule.length > 0);
  for (const rule of colorRule) assert(rule.includes(':not([data-danger="true"])'), rule);
});

test("theme labels and presets expose only paper and graphite everywhere", () => {
  assert.deepEqual([...THEME_PRESETS], ["paper", "graphite"]);
  for (const locale of ["zh-CN", "en"] as const) {
    assert.deepEqual(
      Object.keys(settingsLabels[locale]).filter((k) =>
        ["paper", "graphite", "slate", "lagoon"].includes(k),
      ),
      ["paper", "graphite"],
    );
    assert.deepEqual(Object.keys(commandLabels[locale].presets), ["paper", "graphite"]);
    assert.equal(settingsLabels[locale].paper, commandLabels[locale].presets.paper);
    assert.equal(settingsLabels[locale].graphite, commandLabels[locale].presets.graphite);
  }
  const css =
    readFileSync(join(import.meta.dirname, "tokens.css"), "utf8") +
    readFileSync(join(import.meta.dirname, "..", "surfaces/settings/settings.css"), "utf8");
  assert.doesNotMatch(css, /preset="(?:slate|lagoon)"/i);
});

for (const preset of ["paper", "graphite"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`${preset} ${scheme} keeps text, primary action, selection, danger and control contrast`, () => {
      const t = themeTokens(preset, scheme);
      const surfaces = ["bg-surface", "bg-raised", "bg-sidebar", "bg-canvas", "bg-sunken"];
      for (const bg of surfaces) {
        for (const fg of ["text-primary", "text-body", "text-secondary", "text-tertiary"]) {
          assert.ok(
            contrast(t(fg), t(bg)) >= 4.5,
            `${fg} on ${bg} contrast ${contrast(t(fg), t(bg)).toFixed(2)}`,
          );
        }
      }
      for (const bg of ["primary-bg", "primary-hover", "primary-active"]) {
        assert.ok(
          contrast(t("primary-fg"), t(bg)) >= 4.5,
          `primary-fg on ${bg}: ${contrast(t("primary-fg"), t(bg)).toFixed(2)}`,
        );
      }
      assert.ok(contrast(t("accent"), t("picked")) >= 4.5);
      assert.equal(t("segment-shadow"), scheme === "dark" ? "none" : t("segment-shadow"));
      assert.ok(contrast(t("accent"), t("bg-surface")) >= 4.5);
      assert.ok(contrast(t("danger"), t("danger-soft")) >= 4.5);
      assert.ok(contrast(t("danger-fg"), t("danger")) >= 4.5);
      for (const bg of ["bg-surface", "bg-raised"]) {
        assert.ok(contrast(t("control-edge"), t(bg)) >= 3, `control-edge on ${bg}`);
        assert.ok(contrast(t("focus-ring"), t(bg)) >= 3, `focus-ring on ${bg}`);
      }
    });
  }
}
