import { CATALOG, compile, createStateStore, render } from "../../src/index.ts";
import { CASES, type Case } from "./cases.ts";

export interface Measurement {
  name: string;
  compileMs: number;
  renderMs: number;
  eventMs: number;
  persistMs: number;
  persistChars: number;
  nodes: number;
  messageChars: number;
  first: string;
}

const host = { useTicket: () => null, draft() {}, open() {}, copy() {} };

function timed<T>(run: () => T): [T, number] {
  const start = performance.now();
  const value = run();
  return [value, performance.now() - start];
}

function clickIn(value: unknown, seen = new Set<unknown>()): (() => unknown) | undefined {
  if (typeof value !== "object" || value === null || seen.has(value)) return undefined;
  seen.add(value);
  for (const [field, item] of Object.entries(value)) {
    if (field === "onClick" && typeof item === "function") return item as () => unknown;
    const found = clickIn(item, seen);
    if (found) return found;
  }
  return undefined;
}

function countNodes(node: unknown): number {
  if (typeof node !== "object" || node === null || !("children" in node)) return 0;
  return (node.children as unknown[]).reduce<number>((sum, child) => sum + countNodes(child), 1);
}

function run(name: string, { source, clicks = 0, persist = false }: Case): Measurement {
  const state = createStateStore();
  const late: string[] = [];
  const options = {
    state,
    host,
    catalog: CATALOG,
    onDiagnostic: ({ message }: { message: string }) => late.push(message),
  };
  const [program, compileMs] = timed(() => compile(source));
  let [view, renderMs] = timed(() => render(program, options));
  let eventMs = 0;
  for (let count = 0; count < clicks; count += 1) {
    const click = clickIn(view.tree);
    if (!click) break;
    eventMs = Math.max(eventMs, timed(click)[1]);
    const [next, ms] = timed(() => render(program, options));
    view = next;
    renderMs = Math.max(renderMs, ms);
  }
  const [persistChars, persistMs] = persist
    ? timed(() => JSON.stringify(state.snapshot()).length)
    : [0, 0];
  const messages = [...program.diagnostics, ...view.diagnostics].map(({ message }) => message);
  return {
    name,
    compileMs,
    renderMs,
    eventMs,
    persistMs,
    persistChars,
    nodes: countNodes(view.tree),
    messageChars: messages.reduce((sum, text) => sum + text.length, 0),
    first: (messages[0] ?? late[0] ?? "").slice(0, 80),
  };
}

const warm = compile(
  '<Row>{[1, 2].map((x) => <Text key={x}>{x.toLocaleString("en")}</Text>)}</Row>',
);
for (let round = 0; round < 30; round += 1)
  render(warm, { state: createStateStore(), host, catalog: CATALOG });

const only = process.argv.slice(2);
for (const [name, probe] of Object.entries(CASES))
  if (only.length === 0 || only.includes(name)) console.log(JSON.stringify(run(name, probe)));
