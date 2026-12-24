import {
  type Catalog,
  compile,
  createStateStore,
  type Host,
  render,
  type StateStore,
  type ViewNode,
} from "../../src/index.ts";

export type Node = Exclude<ViewNode, string>;

export interface Options {
  catalog?: Catalog;
  host?: Partial<Host>;
  state?: StateStore;
}

export function open(
  source: string,
  { catalog, host = {}, state = createStateStore() }: Options = {},
) {
  const calls: string[] = [];
  const late: string[] = [];
  const program = compile(source);
  const fullHost: Host = {
    useTicket: () => undefined,
    draft: (text) => {
      calls.push(`draft:${text}`);
    },
    open: (text) => {
      calls.push(`open:${text}`);
    },
    copy: (text) => {
      calls.push(`copy:${text}`);
    },
    ...host,
  };
  const draw = () =>
    render(program, { state, host: fullHost, catalog, onDiagnostic: (d) => late.push(d.message) });
  const view = draw();
  return {
    calls,
    late,
    state,
    draw,
    tree: view.tree as Node,
    messages: [...program.diagnostics, ...view.diagnostics].map((d) => d.message),
  };
}

export function find(node: ViewNode, tag: string): Node {
  const visit = (current: ViewNode): Node | undefined => {
    if (typeof current === "string") return undefined;
    if (current.tag === tag) return current;
    for (const child of current.children) {
      const match = visit(child);
      if (match) return match;
    }
    return undefined;
  };
  const match = visit(node);
  if (!match) throw new Error(`No <${tag}>`);
  return match;
}

export function fire(node: Node, name: string, ...args: unknown[]): unknown {
  return (node.props[name] as (...values: unknown[]) => unknown)(...args);
}

export function text(node: ViewNode): string {
  return typeof node === "string" ? node : node.children.map(text).join("");
}
