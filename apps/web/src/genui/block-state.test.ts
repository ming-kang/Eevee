import assert from "node:assert/strict";
import test from "node:test";
import { compile, createCompiler, isViewNode, render, type ViewNode } from "@eevee/genui";
import { type BlockState, createBlockState } from "./block-state.ts";

const host = (status = "running") => ({
  useTicket: () => ({ status }),
  draft() {},
  open() {},
  copy() {},
});
function show(source: string, state: BlockState, status?: string) {
  return controls(compile(source, { partial: true }), state, status);
}
function controls(program: ReturnType<typeof compile>, state: BlockState, status?: string) {
  const { tree } = render(program, { state, host: host(status) });
  const nodes = new Map<string, Record<string, unknown>>();
  const visit = (node: ViewNode) => {
    if (typeof node === "string" || !isViewNode(node)) return;
    nodes.set(node.tag, node.props);
    node.children.forEach(visit);
  };
  visit(tree);
  return (tag: string) => nodes.get(tag) ?? {};
}
const change = (props: Record<string, unknown>, value: unknown) => {
  assert.ok(typeof props.onChange === "function");
  props.onChange(value);
};

const SLIDER = `const [days, setDays] = useState(7)
<Slider label="Days" value={days} onChange={setDays} />`;

test("a slider drives later controls through preview, rewrites and closing the block", () => {
  const state = createBlockState();
  const next = createCompiler({ preview: true });
  const preview = (source: string) => controls(next(source, { partial: true }), state);
  change(preview(SLIDER)("Slider"), 30);
  const more = `${SLIDER}\n<Stat label="Weeks" value={days / 7} />`;
  assert.equal(preview(more)("Stat").value, 30 / 7);
  assert.equal(preview(`${SLIDER}\n<Stat`)("Slider").value, 30);
  const revised = `${SLIDER.replace("(7)", "(14)")}\n<Stat label="Hours" value={days * 24} />`;
  assert.equal(preview(revised)("Stat").value, 720);
  assert.equal(controls(next(revised), state)("Stat").value, 720);
  assert.deepEqual(state.changes().values, { days: 30 });
});

test("an untouched value follows a live initial value; a touched one stays", () => {
  const source = `const ticket = useTicket("t-1")
const [status, setStatus] = useState(ticket.status)
<Input value={status} onChange={setStatus} />`;
  const state = createBlockState();
  assert.equal(show(source, state, "loading")("Input").value, "loading");
  const input = show(source, state, "running")("Input");
  assert.equal(input.value, "running");
  change(input, "mine");
  assert.equal(show(source, state, "done")("Input").value, "mine");
});

test("reset returns to the initial value and leaves nothing to save", () => {
  const state = createBlockState({ values: { days: 30 }, typed: new Set() });
  assert.equal(show(SLIDER, state)("Slider").value, 30);
  assert.deepEqual(state.touched(), ["days"]);
  state.reset();
  assert.equal(show(SLIDER, state)("Slider").value, 7);
  assert.deepEqual(state.changes().values, {});
});

test("moving a control back to where it started counts as unchanged", () => {
  const state = createBlockState();
  change(show(SLIDER, state)("Slider"), 30);
  change(show(SLIDER, state)("Slider"), 7);
  assert.deepEqual(state.touched(), []);
});

test("typed text is marked so that it is never written to disk", () => {
  const state = createBlockState();
  const slider = show(SLIDER, state)("Slider");
  state.typing(() => change(slider, 8));
  assert.deepEqual([...state.changes().typed], ["days"]);
  const restored = createBlockState(state.changes());
  change(show(SLIDER, restored)("Slider"), 9);
  assert.deepEqual([...restored.changes().typed], ["days"]);
});

test("one event that sets several values notifies once", () => {
  const state = createBlockState();
  const source = `const [a, setA] = useState(1)
const [b, setB] = useState(1)
<Slider value={a} onChange={(next) => { setA(next); setB(next); }} />`;
  const slider = show(source, state)("Slider");
  let heard = 0;
  state.subscribe(() => heard++);
  change(slider, 5);
  assert.equal(heard, 1);
  assert.deepEqual(state.snapshot(), { a: 5, b: 5 });
});
