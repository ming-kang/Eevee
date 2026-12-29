import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const here = new URL("./", import.meta.url);
const sources = ["", "styles/"].flatMap((folder) =>
  readdirSync(new URL(folder, here))
    .filter((name) => /\.(css|tsx)$/.test(name) && name !== "fonts.css")
    .map((name) => ({
      name: folder + name,
      text: readFileSync(new URL(folder + name, here), "utf8"),
    })),
);

const matches = (pattern: RegExp) =>
  sources.flatMap(({ name, text }) =>
    Array.from(text.matchAll(pattern), ([match]) => `${name}: ${match}`),
  );

test("component styles load after Tailwind establishes the base and components layer order", () => {
  assert.deepEqual(matches(/^import ["']\.\/styles\/[^"']+\.css["']/gm), []);
  const sheet = readFileSync(new URL("style.css", here), "utf8");
  assert.match(
    sheet,
    /^@import "tailwindcss";[\s\S]*@import "\.\/styles\/conversation-date\.css";/,
  );
});

test("text sizes scale with the browser's font size setting", () => {
  assert.deepEqual(matches(/text-\[[\d.]+px\]|font-size(?:-override)?:\s*[\d.]+px/g), []);
});

test("media queries only use features browsers know", () => {
  const known =
    /^\(\s*(?:(?:min|max)-(?:width|height|resolution)|hover|pointer|prefers-[\w-]+|forced-colors)\s*:/;
  const unknown = matches(/@media[^{]*/g).filter((rule) =>
    (rule.match(/\([^()]*\)/g) ?? []).some((feature) => !known.test(feature)),
  );
  assert.deepEqual(unknown, []);
});

test("signs of ongoing work keep moving gently when motion is reduced", () => {
  const css = sources.filter(({ name }) => name.endsWith(".css"));
  const gentle = css.find(({ name }) => name.endsWith("accommodations.css"))?.text ?? "";
  const kept = gentle.slice(gentle.indexOf(".animate-spin,"), gentle.indexOf("2.4s"));
  const working = css.flatMap(({ text }) =>
    Array.from(
      text.matchAll(/([^{};]+)\{[^{}]*animation:\s*ev-(?:spin|dot|typing)\b[^{}]*infinite/g),
      ([, selector = ""]) => selector.replace(/\s+/g, " ").trim(),
    ),
  );
  assert.ok(working.length >= 3);
  assert.deepEqual(
    working.filter((selector) => !kept.includes(selector)),
    [],
  );
});

test("router header bar layout is not toggled by draft or find state", () => {
  const css = readFileSync(new URL("styles/transcript.css", here), "utf8");
  assert.doesNotMatch(css, /\.router-bar[^\n{]*\{[^}]*display:\s*none/);
});

test("the transcript has no jump row or bottom-edge text mask", () => {
  const css = readFileSync(new URL("styles/transcript.css", here), "utf8");
  assert.doesNotMatch(css, /\.jump-latest|\.jump-badge|--ev-line-cut/);
  assert.doesNotMatch(css, /\.transcript(?:-frame)?[^{]*\{[^}]*mask-image:/);
});

test("open chat work uses the same scroll limit during and after a run, relative to the reading pane", () => {
  const css = readFileSync(new URL("styles/transcript.css", here), "utf8");
  const pane = css.match(/\.transcript-frame > \.transcript\s*\{([^}]*)\}/)?.[1] ?? "";
  const steps = css.match(/\.transcript-frame \.worked-steps\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(pane, /container-type:\s*size/);
  assert.match(steps, /max-height:\s*min\(18rem, 40cqh\)/);
  assert.match(steps, /overflow-y-auto/);
  assert.doesNotMatch(steps, /overscroll-contain|mask-image/);
  assert.doesNotMatch(css, /^\s*\.worked-steps\[data-live=/m);
});

test("chat previews grow inside the shared list instead of creating another vertical viewport", () => {
  const css = readFileSync(new URL("styles/transcript.css", here), "utf8");
  const previews =
    css.match(
      /\.transcript-frame \.worked-steps :is\(\.tool-preview, \.tool-arguments\)\s*\{([^}]*)\}/,
    )?.[1] ?? "";
  assert.match(previews, /max-height:\s*none/);
  assert.doesNotMatch(previews, /overflow-hidden|overflow:\s*hidden/);
});

test("narrow GenUI footers leave the center clear for the floating jump button", () => {
  const css = readFileSync(new URL("styles/genui.css", here), "utf8");
  const narrow = css.match(/@container \(max-width: 28rem\) \{([\s\S]*?)\n {2}\}/)?.[1] ?? "";
  assert.match(narrow, /\.genui-host-actions[^{}]*\{[^}]*basis-full justify-between/);
  assert.match(
    narrow,
    /\.genui-host-actions > button[^{}]*\{[^}]*max-width: calc\(50% - 1\.5rem\)/,
  );
});

test("the composer stroke stays independent of shadow spread at fractional pane positions", () => {
  const css = readFileSync(new URL("styles/composer.css", here), "utf8");
  const box = css.match(/^\s*\.composer-box\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.match(box, /outline: var\(--ev-hairline\) solid var\(--ev-stroke-color\)/);
  assert.doesNotMatch(box, /var\(--ev-shadow-(?:stroke|panel)\)/);
});

test("the dark composer lift excludes the tray and light panel shadows have no spread", () => {
  const css = readFileSync(new URL("styles/composer.css", here), "utf8");
  const panel = css.match(/^\s*\.composer-panel\s*\{([^}]*)\}/m)?.[1] ?? "";
  const shadow = /box-shadow:\s*([^;]+)/.exec(panel)?.[1] ?? "";
  assert.equal(shadow.match(/\brgb\(/g)?.length, 2);
  assert.doesNotMatch(shadow, /-\d|inset|--ev-shadow-stroke/);
  assert.match(css, /^\s*\.composer-box\s*\{[^}]*background:\s*var\(--ev-surface\)/m);
  const dark = /\[data-theme="dark"\][^{}]*>\s*\.composer-box\s*\{[^}]+/.exec(css)?.[0] ?? "";
  assert.match(dark, /\.composer-panel:not\(:has\(\s*>?\s*\.composer-queue\)\)/);
  assert.match(dark, /background:\s*color-mix\(in oklab,[^;]*--ev-fill[^;]*--ev-surface/);
});

test("bubbles use distinct accent mixes in each mode, including user messages in history", () => {
  const tokens = readFileSync(new URL("styles/tokens.css", here), "utf8");
  const transcript = readFileSync(new URL("styles/transcript.css", here), "utf8");
  const history = readFileSync(new URL("styles/history-tree.css", here), "utf8");
  const light = /:root\s*\{([^}]*)\}/.exec(tokens)?.[1] ?? "";
  const dark = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(tokens)?.[1] ?? "";
  const graphite = /\[data-theme-preset="graphite"\]\s*\{([^}]*)\}/.exec(tokens)?.[1] ?? "";
  const strengths = (block: string) => {
    const mix = (role: string) => {
      const value = new RegExp(`--ev-bubble-${role}:\\s*([^;]+)`).exec(block)?.[1] ?? "";
      const match =
        /^color-mix\(in oklab,\s*var\(--ev-accent\)\s+([\d.]+)%,\s*var\(--ev-surface\)\)$/.exec(
          value,
        );
      assert.ok(match, `${role}: ${value}`);
      return Number(match[1]);
    };
    const worker = mix("worker");
    const user = mix("user");
    const router = mix("router");
    assert.ok(worker > 0 && worker < user && user < router && router < 100);
    return [worker, user, router];
  };
  const darkMix = strengths(dark);
  const lightMix = strengths(light);
  const graphiteMix = strengths(graphite);
  for (const [index, strength] of lightMix.entries()) {
    assert.notEqual(strength, darkMix[index]);
    assert.notEqual(graphiteMix[index], darkMix[index]);
    assert.ok(strength > (graphiteMix[index] ?? 0));
  }
  assert.match(transcript, /\.user-bubble\s*\{[^}]*background:\s*var\(--ev-bubble-user\)/);
  assert.match(transcript, /\.worker-bubble\s*\{[^}]*background:\s*var\(--ev-bubble-worker\)/);
  assert.match(
    transcript,
    /\.worker-bubble\[data-speaker="Router"\]\s*\{[^}]*background:\s*var\(--ev-bubble-router\)/,
  );
  assert.match(
    history,
    /\.history-entry\[data-source="user"\] \.history-main\s*\{[^}]*background:\s*var\(--ev-bubble-user\)/,
  );
  assert.match(history, /\.history-result\[aria-pressed="true"\]\s*\{[^}]*var\(--ev-selected\)/);
  assert.match(
    transcript,
    /\.transcript-action\[aria-pressed="true"\]\s*\{[^}]*var\(--ev-selected\)/,
  );
});

test("the sticky fence toolbar mixes the theme fill with the code surface", () => {
  const css = readFileSync(new URL("style.css", here), "utf8");
  const toolbar = /\.fence-toolbar\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(toolbar, /\bsticky\b/);
  assert.match(toolbar, /background:\s*color-mix\(in oklab,[^;]*--ev-fill[^;]*--ev-code-bg/);
  assert.match(css, /\.markdown pre\s*\{[^}]*background:\s*var\(--ev-code-bg\)/);
});

test("only a running tool marks the rail and its status never overrides failures", () => {
  const css = readFileSync(new URL("styles/transcript.css", here), "utf8");
  assert.match(
    css,
    /\.worked-list > \.worked-step\[data-running="true"\][^{]*::before\s*\{[^}]*background:\s*var\(--ev-accent\)/,
  );
  assert.match(
    css,
    /\.worked-step\[data-running="true"\] > \.tool-row [^{]*\.tool-status:not\(\[data-failed\]\)[^{]*\{[^}]*color:\s*var\(--ev-accent\)/,
  );
  assert.match(css, /\.tool-status\[data-failed="true"\]\s*\{[^}]*color:\s*var\(--ev-danger\)/);
});

test("shine pause rules outrank every active shine animation selector", () => {
  const css = readFileSync(new URL("styles/transcript.css", here), "utf8");
  const specificity = (selector: string): [number, number] => [
    (selector.match(/\.|[[]/g) ?? []).length,
    (selector.match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length,
  ];
  const outranks = (a: [number, number], b: [number, number]) =>
    a[0] !== b[0] ? a[0] > b[0] : a[1] >= b[1];
  const activeSelectors = [
    '.thoughts-toggle[data-active="true"] .thoughts-label',
    '.worked-title[data-live="true"]',
    '.worked-step[data-running="true"] > .tool-row .tool-name',
  ];
  const pauseBlock = css.slice(
    css.indexOf('[data-shine-paused="true"]'),
    css.indexOf(".tool-duration"),
  );
  assert.ok(pauseBlock.includes("animation-play-state: paused"));
  for (const active of activeSelectors) {
    assert.ok(
      pauseBlock.includes(`[data-shine-paused="true"] ${active}`),
      `missing gated pause selector for ${active}`,
    );
  }
  for (const rule of pauseBlock.matchAll(/([^{}]+)\{[^{}]*animation-play-state:\s*paused/g)) {
    for (const selector of rule[1]?.split(",").map((s) => s.trim()) ?? []) {
      for (const active of activeSelectors) {
        if (active.endsWith(selector.split(" ").at(-1) ?? "")) {
          assert.ok(
            outranks(specificity(selector), specificity(active)),
            `${selector} <= ${active}`,
          );
        }
      }
    }
  }
});

test("work records scale with the reader instead of staying at a fixed UI size", () => {
  const tokens = readFileSync(new URL("styles/tokens.css", here), "utf8");
  const transcript = readFileSync(new URL("styles/transcript.css", here), "utf8");
  for (const level of ["detail", "meta"]) {
    assert.match(tokens, new RegExp(`--ev-reading-${level}: [^;]*var\\(--ev-reading-size\\)`));
    assert.ok(transcript.includes(`var(--ev-reading-${level})`));
  }
});

test("reading surfaces share a baseline while chrome stays independent of the reading size", () => {
  const tokens = readFileSync(new URL("styles/tokens.css", here), "utf8");
  assert.match(tokens, /--ev-ui-size: [\d.]+rem;/);
  assert.match(tokens, /--ev-code-size: var\(--ev-reading-detail\)/);
  for (const [file, selector] of [
    ["style.css", ".markdown"],
    ["styles/transcript.css", ".user-message"],
    ["styles/history-tree.css", ".history-main"],
    ["styles/composer.css", ".composer-box .composer-row textarea"],
  ] as const) {
    const sheet = readFileSync(new URL(file, here), "utf8");
    const body = sheet.split(`${selector} {`)[1]?.split("}")[0] ?? "";
    assert.match(body, /line-height: var\(--ev-reading-line\)/, selector);
  }
});

test("Markdown task checkboxes replace markers in both tight and loose lists outside Tickets", () => {
  const css = readFileSync(new URL("style.css", here), "utf8");
  const tasks = css.match(/\.markdown li:has\(([^{}]+)\)\s*\{[^}]*list-none/)?.[1] ?? "";
  assert.match(tasks, /> input\[type="checkbox"\]:first-child/);
  assert.match(tasks, /> p:first-child > input\[type="checkbox"\]:first-child/);
});

test("the copy control has its own space beside the scrolling Markdown table", () => {
  const css = readFileSync(new URL("style.css", here), "utf8");
  assert.match(css, /\.markdown-table-frame\s*\{[^}]*grid-cols-\[minmax\(0,1fr\)_auto\]/);
  assert.doesNotMatch(css, /\.table-copy\s*\{[^}]*absolute/);
});

test("only the scrolled area or a directly hovered thumb lights up", () => {
  const workbench = readFileSync(new URL("styles/workbench.css", here), "utf8");
  assert.match(workbench, /\*\s*\{\s*scrollbar-width: thin/);
  assert.match(workbench, /::-webkit-scrollbar-button\s*\{[^}]*display:\s*none/);
  assert.doesNotMatch(workbench, /\*:hover\s*(?:\{\s*scrollbar-color|::-webkit-scrollbar-thumb)/);
  assert.match(
    workbench,
    /\[data-scrolling\]::-webkit-scrollbar-thumb\s*\{[^}]*var\(--ev-scrollbar\)/,
  );
  assert.match(workbench, /::-webkit-scrollbar-thumb:hover/);
  for (const name of ["transcript.css", "history-tree.css", "task-reader.css"]) {
    const css = readFileSync(new URL(`styles/${name}`, here), "utf8");
    assert.doesNotMatch(css, /::-webkit-scrollbar/, name);
  }
  const tree = readFileSync(new URL("pierre-file-tree.tsx", here), "utf8");
  assert.match(tree, /enableScrollbars\(shadow\)/);
  assert.match(tree, /\[data-scrolling\][^{]*\{[^}]*--trees-scrollbar-thumb-current:/);
  const history = readFileSync(new URL("styles/history-tree.css", here), "utf8");
  assert.doesNotMatch(
    /\.history-modes\s*\{[^}]*overflow-x-auto/.exec(history)?.[0] ?? "",
    /overflow/,
  );
});

test("reopening a docked conversation restores its reading anchor at the final width", () => {
  const css = readFileSync(new URL("styles/workbench.css", here), "utf8");
  const workbench = /\.workbench\s*\{([^}]+)\}/.exec(css)?.[1];
  assert.ok(workbench);
  assert.doesNotMatch(workbench, /transition(?:-property)?:[^;]*(?:grid-template-columns|all)/);
  const accommodations = readFileSync(new URL("styles/accommodations.css", here), "utf8");
  assert.match(
    accommodations,
    /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\*[^{}]*\{[^}]*transition-duration: 0s !important/,
  );
});

test("the center page has continuous edges and a full height resize target", () => {
  const css = readFileSync(new URL("styles/workbench.css", here), "utf8");
  const sash = /\.sash\s*\{([^}]+)\}/.exec(css)?.[1] ?? "";
  const indicator = /\.sash::after\s*\{([^}]+)\}/.exec(css)?.[1] ?? "";
  assert.match(sash, /width: 8px/);
  assert.match(sash, /height: auto/);
  assert.match(sash, /overflow: visible/);
  assert.match(indicator, /pointer-events-none/);
  assert.match(indicator, /inset-y-0/);
  const tokens = readFileSync(new URL("styles/tokens.css", here), "utf8");
  assert.match(tokens, /--ev-page-canvas:\s*color-mix\(in oklab,[^;]*--ev-canvas[^;]*--ev-surface/);
  assert.match(
    css,
    /\.workbench-center\s*\{[^}]*--ev-canvas:\s*var\(--ev-page-canvas\)[^}]*background:\s*var\(--ev-canvas\)/,
  );
  assert.match(css, /\.workbench-center \.pane\.board-detail\s*\{[^}]*bg-canvas/);
  assert.match(
    css,
    /\.workbench\[data-nav-closed="false"\] > \.workbench-center[^{}]*\{[^}]*border-left/,
  );
  assert.match(
    css,
    /\.workbench\[data-chat-closed="false"\] > \.workbench-center[^{}]*\{[^}]*border-right/,
  );
  assert.match(css, /@media \(hover: hover\)\s*\{\s*\.sash:hover::after/);
  assert.match(css, /@media \(forced-colors: active\)\s*\{\s*\.sash::after\s*\{[^}]*CanvasText/);
});

test("document tabs show the close affordance without hover or selection", () => {
  const css = readFileSync(new URL("style.css", here), "utf8");
  const close = /\.document-tab-close\s*\{([^}]+)\}/.exec(css)?.[1];
  assert.ok(close);
  assert.doesNotMatch(close, /opacity-0|invisible|hidden/);
});

test("all themes distinguish navigation, conversation and the brighter work page", () => {
  const tokens = readFileSync(new URL("styles/tokens.css", here), "utf8");
  const palettes = tokens.split("}").filter((rule) => rule.includes("--ev-sidebar: oklch("));
  assert.ok(palettes.length > 0);
  for (const palette of palettes) {
    const level = (name: string) =>
      Number(new RegExp(`--ev-${name}: oklch\\(([\\d.]+)%`).exec(palette)?.[1]);
    assert.ok(level("sidebar") + 2 <= level("canvas"), palette);
    assert.ok(level("canvas") + 2 <= level("surface"), palette);
  }
});

test("empty checkboxes, radio buttons and switches stand out from every theme", () => {
  const tokens = readFileSync(new URL("styles/tokens.css", here), "utf8");
  const lightness = (block: string, name: string) =>
    Number(new RegExp(`--ev-${name}: oklch\\(([\\d.]+)%`).exec(block)?.[1]) / 100;
  const themes = tokens
    .split("}")
    .filter((block) => ["canvas", "surface", "fg"].every((name) => lightness(block, name) > 0));
  assert.equal(themes.length, 8);
  for (const theme of themes) {
    const border = ((lightness(theme, "fg") + lightness(theme, "canvas")) / 2) ** 3;
    const surface = lightness(theme, "surface") ** 3;
    const [light, dark] = border > surface ? [border, surface] : [surface, border];
    assert.ok((light + 0.05) / (dark + 0.05) >= 3, theme.slice(0, 60));
  }
});

test("a deferred question shares one row with its ticket link, without the expanded card", () => {
  const css = readFileSync(new URL("styles/question-decision.css", here), "utf8");
  assert.doesNotMatch(/\.question-root\s*\{[^}]+/.exec(css)?.[0] ?? "", /border|bg-surface/);
  assert.match(css, /\.question-root\[data-collapsed\]\s*\{[^}]*\bflex\b/);
  assert.match(css, /\[data-collapsed\] \.question-ticket > span\s*\{[^}]*sr-only/);
  assert.match(css, /\.question-folded-subject\s*\{[^}]*truncate/);
});
