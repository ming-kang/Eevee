import assert from "node:assert/strict";
import test from "node:test";
import {
  arrowHead,
  drawMarks,
  fitImage,
  isDrawn,
  type Mark,
  markedFile,
  markWidth,
  nextNumber,
  pointIn,
} from "./image-marks.ts";
import { pictureIndex } from "./preview.ts";

const box: Mark = { tool: "box", from: { x: 10, y: 20 }, to: { x: 60, y: 50 } };
const number = (value: number): Mark => ({ tool: "number", at: { x: 5, y: 5 }, value });

test("marks stay inside the picture, scale with it and number themselves", () => {
  const photo = { width: 4000, height: 3000 };
  assert.deepEqual(fitImage(photo, { width: 800, height: 900 }), {
    width: 800,
    height: 600,
    scale: 0.2,
  });
  assert.equal(fitImage({ width: 40, height: 30 }, { width: 800, height: 900 }).scale, 1);
  assert.deepEqual(pointIn({ x: -5, y: 9000 }, photo), { x: 0, y: 3000 });
  assert.ok(markWidth(photo) > markWidth({ width: 1440, height: 900 }));
  assert.equal(markWidth({ width: 20, height: 20 }), 2);

  assert.equal(nextNumber([]), 1);
  assert.equal(nextNumber([number(1), box, number(2)]), 3);
  assert.ok(isDrawn(number(1), 20));
  assert.ok(isDrawn(box, 20));
  assert.ok(!isDrawn({ ...box, to: { x: 12, y: 20 } }, 20));

  const [left, right] = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 4);
  assert.ok(left.x < 100 && left.x > 70 && Math.abs(left.y + right.y) < 1e-9);
});

test("a marked photo stays a JPEG and anything else becomes a PNG", () => {
  assert.deepEqual(markedFile("海边.jpg", "image/jpeg"), { name: "海边.jpg", type: "image/jpeg" });
  assert.deepEqual(markedFile("shot.v2.webp", "image/webp"), {
    name: "shot.v2.png",
    type: "image/png",
  });
  assert.deepEqual(markedFile("clipboard", "image/bmp"), {
    name: "clipboard.png",
    type: "image/png",
  });
});

test("every mark is drawn with a light edge so it shows on any background", () => {
  const strokes: string[] = [];
  const written: string[] = [];
  const nothing = () => {};
  const pen = {
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 0,
    lineCap: "butt",
    lineJoin: "miter",
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
    beginPath: nothing,
    moveTo: nothing,
    lineTo: nothing,
    rect: nothing,
    arc: nothing,
    fill: nothing,
    stroke: () => strokes.push(pen.strokeStyle),
    fillText: (text: string) => written.push(text),
  };
  drawMarks(
    pen as unknown as CanvasRenderingContext2D,
    [box, { ...box, tool: "arrow" }, number(3)],
    4,
  );
  const light = strokes.filter((color) => color.startsWith("rgb(255 255 255"));
  assert.equal(light.length, 3);
  assert.deepEqual(written, ["3"]);
});

test("the picture that was opened is the one shown and marked, even next to a copy of itself", () => {
  const pictures = ["a.png", "b.png", "b.png"].map((name) => ({ name, src: "data:image/png,x" }));
  for (const [index, picture] of pictures.entries())
    assert.equal(pictureIndex(pictures, picture), index);
  assert.equal(pictureIndex(pictures, { name: "b.png", src: "data:image/png,x" }), 1);
  assert.equal(pictureIndex(pictures, { name: "c.png", src: "data:image/png,y" }), -1);
});
