import mermaid, { type MermaidConfig } from "mermaid";
import type { Drawing } from "./diagrams.ts";

const FONT = '"Segoe UI", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
const SERIES = ["accent", "ansi-blue", "ansi-green", "ansi-orange", "ansi-magenta", "ansi-violet"];

function paints() {
  const probe = document.createElement("span");
  probe.hidden = true;
  document.body.append(probe);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  return {
    // Mermaid reads neither oklch() nor color-mix(), so settle for the pixel they paint.
    hex(name: string, strength = 1) {
      if (!context) return "#888888";
      for (const [token, alpha] of [
        ["surface", 1],
        [name, strength],
      ] as const) {
        probe.style.color = `var(--ev-${token})`;
        context.globalAlpha = alpha;
        context.fillStyle = getComputedStyle(probe).color;
        context.fillRect(0, 0, 1, 1);
      }
      const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
      return `#${[red, green, blue].map((part) => part.toString(16).padStart(2, "0")).join("")}`;
    },
    done: () => probe.remove(),
  };
}

function config(): MermaidConfig {
  const { hex, done } = paints();
  const ink = hex("fg");
  const series = Array.from({ length: 12 }, (_, index) =>
    hex(SERIES[index % SERIES.length] ?? "accent", index < SERIES.length ? 0.3 : 0.16),
  );
  const numbered = (prefix: string, from: number, values: readonly string[]) =>
    Object.fromEntries(values.map((value, index) => [`${prefix}${index + from}`, value]));
  const themeVariables = {
    darkMode: document.documentElement.dataset.theme === "dark",
    fontFamily: FONT,
    fontSize: "14px",
    background: hex("code-bg"),
    mainBkg: hex("surface"),
    primaryColor: hex("surface"),
    primaryTextColor: ink,
    primaryBorderColor: hex("border-strong"),
    secondaryColor: hex("fill"),
    secondaryTextColor: ink,
    tertiaryColor: hex("canvas"),
    tertiaryTextColor: ink,
    textColor: ink,
    titleColor: ink,
    lineColor: hex("muted"),
    clusterBkg: hex("canvas"),
    clusterBorder: hex("border"),
    edgeLabelBackground: hex("code-bg"),
    noteBkgColor: hex("warning", 0.16),
    noteTextColor: ink,
    noteBorderColor: hex("warning", 0.5),
    errorBkgColor: hex("danger", 0.1),
    errorTextColor: hex("danger"),
    gridColor: hex("border-strong"),
    sectionBkgColor: hex("fill"),
    sectionBkgColor2: hex("fill"),
    altSectionBkgColor: hex("surface"),
    taskBkgColor: hex("accent", 0.3),
    taskBorderColor: hex("accent", 0.6),
    activeTaskBkgColor: hex("ansi-blue", 0.3),
    activeTaskBorderColor: hex("ansi-blue", 0.6),
    doneTaskBkgColor: hex("fg", 0.12),
    doneTaskBorderColor: hex("fg", 0.3),
    critBkgColor: hex("danger", 0.3),
    critBorderColor: hex("danger", 0.6),
    todayLineColor: hex("danger"),
    taskTextColor: ink,
    taskTextDarkColor: ink,
    taskTextLightColor: ink,
    taskTextOutsideColor: ink,
    pieTitleTextColor: ink,
    pieSectionTextColor: ink,
    pieLegendTextColor: ink,
    pieOpacity: "1",
    pieStrokeColor: hex("surface"),
    pieOuterStrokeColor: hex("border-strong"),
    ...numbered("pie", 1, series),
    ...numbered("cScale", 0, series),
    ...numbered("git", 0, series.slice(0, 8)),
    ...numbered("gitBranchLabel", 0, Array(8).fill(ink)),
    commitLabelColor: ink,
    commitLabelBackground: hex("surface"),
    ...numbered("cScaleLabel", 0, Array(12).fill(ink)),
    xyChart: { plotColorPalette: SERIES.map((name) => hex(name, 0.7)).join(",") },
  };
  done();
  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    secure: [
      "secure",
      "securityLevel",
      "startOnLoad",
      "maxTextSize",
      "suppressErrorRendering",
      "maxEdges",
      "layout",
      "htmlLabels",
      "fontFamily",
      "themeCSS",
    ],
    layout: "dagre",
    look: "classic",
    htmlLabels: false,
    fontFamily: FONT,
    theme: "base",
    themeVariables,
    themeCSS: `.eventWrapper { filter: none; } .grid .tick line { stroke: ${themeVariables.gridColor}; }`,
    // Without HTML labels, Mermaid widens short nodes but leaves their text off center.
    flowchart: { minNodeWidth: 0 },
    state: { minNodeWidth: 0 },
  };
}

function toImage(svg: SVGSVGElement) {
  const { width, height } = svg.viewBox.baseVal;
  if (width && height) {
    svg.setAttribute("width", String(Math.ceil(width)));
    svg.setAttribute("height", String(Math.ceil(height)));
  }
  svg.style.removeProperty("max-width");
  const markup = new XMLSerializer().serializeToString(svg);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
}

let drawn = 0;

export async function drawDiagram(text: string): Promise<Drawing> {
  const stage = document.createElement("div");
  stage.className = "diagram-stage";
  stage.setAttribute("aria-hidden", "true");
  document.body.append(stage);
  try {
    mermaid.initialize(config());
    const { svg } = await mermaid.render(`ev-diagram-${++drawn}`, text, stage);
    stage.innerHTML = svg;
    const image = stage.querySelector("svg");
    return image ? { src: toImage(image) } : { error: "Mermaid returned no image" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    stage.remove();
  }
}
