const tags = new Set(
  "p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd blockquote pre table thead tbody tr td th br code em strong b i s u sub sup".split(
    " ",
  ),
);
const drop = new Set("script style template iframe object embed svg math".split(" "));

export function externalLink(value: string | null) {
  return value && /^(https?:\/\/|mailto:)/i.test(value) ? value : undefined;
}

function span(value: string | null) {
  return value && /^[1-9]\d{0,2}$/.test(value) ? Number(value) : undefined;
}

export function wordElement(tag: string, read: (name: string) => string | null) {
  if (drop.has(tag)) return { kind: "drop" } as const;
  if (tag === "img") {
    const src = read("src");
    const alt = read("alt") ?? "";
    return src && /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[a-z0-9+/]+=*$/i.test(src)
      ? ({ kind: "image", src, alt } as const)
      : ({ kind: "text", alt } as const);
  }
  const mark = read("id");
  const id = mark?.startsWith("fp-word-") ? mark : undefined;
  if (tag === "a") {
    const href = read("href");
    if (href?.startsWith("#fp-word-")) return { kind: "anchor", href, id } as const;
    const url = externalLink(href);
    if (url) return { kind: "external", url, id } as const;
    return { kind: "tag", tag: "span", id } as const;
  }
  if (tag === "td" || tag === "th")
    return {
      kind: "tag",
      tag,
      id,
      colSpan: span(read("colspan")),
      rowSpan: span(read("rowspan")),
    } as const;
  if (tags.has(tag)) return { kind: "tag", tag, id } as const;
  return { kind: "unwrap" } as const;
}
