export const PAGE_SIZES = [10, 15, 30];

export function boardPages(size = 15) {
  return { size: PAGE_SIZES.includes(size) ? size : 15, open: 1, closed: 1 };
}

export function paginateSlice<T>(
  items: readonly T[],
  requestedPage: number,
  pageSize: number,
  total = items.length,
) {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(pageCount, Math.max(1, requestedPage));
  const start = (page - 1) * pageSize;
  const to = Math.min(total, start + pageSize);
  return { page, pageCount, items: items.slice(start, to), from: total ? start + 1 : 0, to };
}

export function paginationItems(
  page: number,
  pageCount: number,
  compact = false,
): readonly (number | "ellipsis")[] {
  if (compact && pageCount > 3) {
    const middle = Math.max(2, Math.min(page, pageCount - 1));
    if (middle === 2) return [1, 2, "ellipsis", pageCount];
    if (middle === pageCount - 1) return [1, "ellipsis", middle, pageCount];
    return [1, "ellipsis", middle, "ellipsis", pageCount];
  }
  if (pageCount <= 7) return Array.from({ length: pageCount }, (_, i) => i + 1);
  if (page <= 4) return [1, 2, 3, 4, 5, "ellipsis", pageCount];
  if (page >= pageCount - 3)
    return [1, "ellipsis", pageCount - 4, pageCount - 3, pageCount - 2, pageCount - 1, pageCount];
  return [1, "ellipsis", page - 1, page, page + 1, "ellipsis", pageCount];
}
