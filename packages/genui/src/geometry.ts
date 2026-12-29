const MAX_COORDINATE = 100_000;
const MAX_LENGTH = 8192;
const SVG_DATA = /^[a-zA-Z0-9+., \t\r\n-]+$/;
const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const ARITY: Readonly<Record<string, number>> = {
  M: 2,
  L: 2,
  H: 1,
  V: 1,
  C: 6,
  S: 4,
  Q: 4,
  T: 2,
  A: 7,
  Z: 0,
};

function coordinates(text: string): number[] | undefined {
  if (text.length > MAX_LENGTH || !SVG_DATA.test(text)) return;
  const values = text.trim().split(/\s*,\s*|\s+/);
  const numbers: number[] = [];
  for (const value of values) {
    NUMBER.lastIndex = 0;
    if (!NUMBER.test(value) || NUMBER.lastIndex !== value.length) return;
    const number = Number(value);
    if (Math.abs(number) > MAX_COORDINATE) return;
    numbers.push(number);
  }
  return numbers;
}

export const DEFAULT_BOX = "0 0 320 180";

export function svgBox(viewBox = DEFAULT_BOX) {
  const [x, y, width, height, extra] = coordinates(viewBox) ?? [];
  if (x === undefined || y === undefined || !width || !height || extra !== undefined) return;
  if (width < 1 || height < 1) return;
  return { x, y, width, height };
}

export function pointsProblem(minimum: number) {
  return (text: string) => {
    const values = coordinates(text);
    if (!values || values.length < 2 * minimum || values.length % 2 !== 0)
      return `needs at least ${minimum} x,y pairs such as "0,5 10,15 30,5"`;
  };
}

function validPath(text: string) {
  if (!/^[Mm]/.test(text)) return false;
  let command = "";
  let arity = 0;
  let count = 0;
  let comma = false;
  for (let index = 0; index < text.length; ) {
    const char = text.charAt(index);
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === ",") {
      if (comma || !count) return false;
      comma = true;
      index++;
      continue;
    }
    const next = ARITY[char.toUpperCase()];
    if (next !== undefined) {
      if (comma || (arity && (!count || count % arity))) return false;
      command = char.toUpperCase();
      arity = next;
      count = 0;
      index++;
      continue;
    }
    NUMBER.lastIndex = index;
    const token = NUMBER.exec(text)?.[0];
    if (!arity || !token || Math.abs(Number(token)) > MAX_COORDINATE) return false;
    if (command === "A") {
      const field = count % arity;
      if (field < 2 && Number(token) < 0) return false;
      if ((field === 3 || field === 4) && token !== "0" && token !== "1") return false;
    }
    comma = false;
    count++;
    index = NUMBER.lastIndex;
  }
  return !comma && (!arity || (count > 0 && count % arity === 0));
}

export function pathProblem(text: string) {
  if (text.length > MAX_LENGTH) return `is longer than ${MAX_LENGTH} characters. Use fewer points`;
  if (!SVG_DATA.test(text) || !validPath(text.trim()))
    return 'needs SVG path data such as "M10 40 Q50 0 90 40"';
}
