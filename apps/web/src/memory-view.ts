export function defaultMemoryView(data: { activeView: readonly unknown[] }) {
  return data.activeView.length ? "active" : "forest";
}

export function memorySearchLabel(id: number) {
  return `${id}+1`;
}
