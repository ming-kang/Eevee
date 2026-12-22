const DROPPED = /[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu;

function headingSlug(text: string): string {
  return text.trim().toLowerCase().replace(DROPPED, "").replaceAll(" ", "-");
}

export function anchorName(href: string): string {
  const raw = href.slice(1);
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

export function headingIndexFor(headings: readonly string[], href: string): number {
  const target = anchorName(href);
  const taken = new Set<string>();
  return headings.findIndex((heading) => {
    const base = headingSlug(heading);
    let slug = base;
    for (let count = 1; taken.has(slug); count++) slug = `${base}-${count}`;
    taken.add(slug);
    return slug === target;
  });
}

export function outlineDepths(levels: readonly number[]): number[] {
  const open: number[] = [];
  return levels.map((level) => {
    while (open.length && (open.at(-1) ?? 0) >= level) open.pop();
    open.push(level);
    return open.length - 1;
  });
}
