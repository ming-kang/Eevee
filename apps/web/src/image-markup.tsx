import { MoveUpRight, Square, Undo2 } from "lucide-react";
import { type PointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAction } from "./api.ts";
import { ProblemError } from "./error-messages.ts";
import { useOverlay } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import {
  drawMarks,
  fitImage,
  isDrawn,
  type Mark,
  type MarkTool,
  markedFile,
  markWidth,
  nextNumber,
  pointIn,
  type Size,
} from "./image-marks.ts";
import { ConfirmDialog, ErrorLine, Loading } from "./ui.tsx";

export type MarkedImage = {
  readonly src: string;
  readonly name: string;
  readonly mimeType: string;
  readonly save: (file: File) => Promise<string>;
};

const TOOLS = [
  ["box", "Box", Square],
  ["arrow", "Arrow", MoveUpRight],
  ["number", "Number", undefined],
] as const satisfies readonly (readonly [MarkTool, string, typeof Square | undefined])[];
const LEAST_DRAG = 4;
const STAGE_MARGIN = 16;
const REMEMBERED = 8;

const editable = new Map<string, { readonly src: string; readonly marks: readonly Mark[] }>();

function remember(saved: string, src: string, marks: readonly Mark[]) {
  editable.set(saved, { src, marks });
  const [oldest] = editable.keys();
  if (editable.size > REMEMBERED && oldest !== undefined) editable.delete(oldest);
}

async function exportImage(image: HTMLImageElement, marks: readonly Mark[], file: MarkedImage) {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const pen = canvas.getContext("2d");
  if (!pen) return;
  pen.drawImage(image, 0, 0);
  drawMarks(pen, marks, markWidth(canvas));
  const { name, type } = markedFile(file.name, file.mimeType);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, type, 0.92));
  return blob && new File([blob], name, { type });
}

export function ImageMarkup({ file, leave }: { file: MarkedImage; leave: () => void }) {
  const { t } = useI18n();
  const [origin] = useState(() => editable.get(file.src) ?? { src: file.src, marks: [] });
  const [marks, setMarks] = useState<readonly Mark[]>(origin.marks);
  const [drawing, setDrawing] = useState<Mark>();
  const [tool, setTool] = useState<MarkTool>("box");
  const [natural, setNatural] = useState<Size>();
  const [room, setRoom] = useState<Size>();
  const [leaving, setLeaving] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const start = useRef<{ id: number; from: Mark }>(undefined);
  const saving = useAction();
  const changed = marks !== origin.marks;
  const stop = () => (changed ? setLeaving(true) : leave());
  useOverlay(!leaving, stop);

  useEffect(() => {
    const node = stage.current;
    if (!node) return;
    const measure = () =>
      setRoom({
        width: node.clientWidth - 2 * STAGE_MARGIN,
        height: node.clientHeight - 2 * STAGE_MARGIN,
      });
    const resized = new ResizeObserver(measure);
    resized.observe(node);
    return () => resized.disconnect();
  }, []);

  const shown = natural && room && fitImage(natural, room);
  useLayoutEffect(() => {
    const node = canvas.current;
    const pen = node?.getContext("2d");
    if (!node || !pen || !shown || !natural) return;
    const density = window.devicePixelRatio || 1;
    node.width = Math.round(shown.width * density);
    node.height = Math.round(shown.height * density);
    pen.scale(node.width / natural.width, node.height / natural.height);
    drawMarks(pen, drawing ? [...marks, drawing] : marks, markWidth(natural));
  });

  const undo = () => setMarks((current) => (current.length ? current.slice(0, -1) : current));
  const undoing = useRef(undo);
  undoing.current = undo;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "z" || !(event.ctrlKey || event.metaKey) || event.shiftKey)
        return;
      event.preventDefault();
      undoing.current();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  function pointAt({ clientX, clientY, currentTarget }: PointerEvent<HTMLElement>) {
    const box = currentTarget.getBoundingClientRect();
    const size = natural ?? { width: 0, height: 0 };
    return pointIn(
      {
        x: ((clientX - box.left) / box.width) * size.width,
        y: ((clientY - box.top) / box.height) * size.height,
      },
      size,
    );
  }
  function moved(event: PointerEvent<HTMLElement>): Mark | undefined {
    const { id, from } = start.current ?? {};
    if (!from || id !== event.pointerId) return;
    const to = pointAt(event);
    return from.tool === "number" ? { ...from, at: to } : { ...from, to };
  }
  function finish(mark: Mark | undefined) {
    start.current = undefined;
    setDrawing(undefined);
    if (mark && shown && isDrawn(mark, LEAST_DRAG / shown.scale)) setMarks([...marks, mark]);
  }

  const save = () =>
    void saving.run(async () => {
      const picture = image.current;
      const marked = picture && (await exportImage(picture, marks, file).catch(() => undefined));
      if (!marked) throw new ProblemError({ text: "The marks couldn’t be added to this image." });
      remember(await file.save(marked), origin.src, marks);
      leave();
    });

  return (
    <>
      <header>
        <fieldset className="mark-tools" aria-label={t("Mark up")}>
          {TOOLS.map(([value, label, Icon]) => (
            <button
              key={value}
              type="button"
              className="icon"
              aria-pressed={tool === value}
              aria-label={t(label)}
              title={t(label)}
              onClick={() => setTool(value)}
            >
              {Icon ? <Icon /> : <span className="mark-number">{nextNumber(marks)}</span>}
            </button>
          ))}
          <button
            type="button"
            className="icon"
            aria-label={t("Undo")}
            title={t("Undo")}
            disabled={!marks.length}
            onClick={undo}
          >
            <Undo2 />
          </button>
        </fieldset>
        <button type="button" className="button" disabled={saving.busy} onClick={stop}>
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={saving.busy || !changed || !natural}
          onClick={save}
        >
          {t("Save marks")}
        </button>
      </header>
      <ErrorLine message={saving.error} />
      <div ref={stage} className="mark-stage">
        {!natural && <Loading />}
        <div
          className="mark-frame"
          hidden={!shown}
          style={shown && { width: shown.width, height: shown.height }}
          onPointerDown={(event) => {
            if (event.button !== 0 || start.current || saving.busy) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            const at = pointAt(event);
            const mark: Mark =
              tool === "number"
                ? { tool, at, value: nextNumber(marks) }
                : { tool, from: at, to: at };
            start.current = { id: event.pointerId, from: mark };
            setDrawing(mark);
          }}
          onPointerMove={(event) => {
            const mark = moved(event);
            if (mark) setDrawing(mark);
          }}
          onPointerUp={(event) => start.current && finish(moved(event))}
          onPointerCancel={() => finish(undefined)}
        >
          <img
            ref={image}
            src={origin.src}
            alt={file.name}
            draggable={false}
            onLoad={({ currentTarget: { naturalWidth: width, naturalHeight: height } }) =>
              setNatural({ width, height })
            }
          />
          <canvas ref={canvas} />
        </div>
      </div>
      {leaving && (
        <ConfirmDialog
          title={t("Discard these marks?")}
          message={t("The marks you just drew will be lost.")}
          confirm={t("Discard marks")}
          onClose={() => setLeaving(false)}
          onConfirm={leave}
        />
      )}
    </>
  );
}
