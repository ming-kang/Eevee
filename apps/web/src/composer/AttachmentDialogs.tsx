import { ArrowUpRight, ListOrdered, Pencil, Square, Undo2 } from "lucide-react";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { Button, Dialog, IconButton } from "../ui/index.ts";
import type { PasteBlock } from "./draft-model.ts";
import { extendMark, type Mark, paintMarks, type Tool } from "./image-marks.ts";
import { useLabels } from "./labels.ts";

export function PasteEditor({
  item,
  close,
  save,
}: {
  item: PasteBlock;
  close: () => void;
  save: (text: string, inline?: boolean) => void;
}) {
  const [value, setValue] = useState(item.text);
  const t = useLabels();
  return (
    <Dialog
      open
      title={item.name}
      onClose={close}
      width="lg"
      footer={
        <>
          <Button onClick={() => save("")}>
            <span>{t.remove}</span>
          </Button>
          <Button onClick={() => save(value, true)} disabled={!value.trim()}>
            <span>{t.inline}</span>
          </Button>
          <Button variant="solid" disabled={!value.trim()} onClick={() => save(value)}>
            <span>{t.save}</span>
          </Button>
        </>
      }
    >
      <textarea
        className="cmp-editor"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-label={item.name}
      />
    </Dialog>
  );
}

const tools = { pencil: Pencil, box: Square, arrow: ArrowUpRight, number: ListOrdered };
function point(event: PointerEvent<HTMLCanvasElement>) {
  const node = event.currentTarget;
  const bounds = node.getBoundingClientRect();
  return {
    x: ((event.clientX - bounds.left) * node.width) / bounds.width,
    y: ((event.clientY - bounds.top) * node.height) / bounds.height,
  };
}

export function ImagePreview({
  src,
  name,
  close,
  save,
}: {
  src: string;
  name: string;
  close: () => void;
  save: (marked: File) => void;
}) {
  const t = useLabels();
  const [tool, setTool] = useState<Tool>();
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const marks = useRef<Mark[]>([]);
  function draw() {
    const target = canvas.current;
    const ctx = target?.getContext("2d");
    if (!target || !ctx || !image.current) return;
    ctx.clearRect(0, 0, target.width, target.height);
    ctx.drawImage(image.current, 0, 0);
    const style = getComputedStyle(target);
    paintMarks(
      ctx,
      marks.current,
      style.getPropertyValue("--danger"),
      style.getPropertyValue("--bg-raised"),
    );
    setDirty(marks.current.length > 0);
  }
  function start() {
    if (!canvas.current || !image.current) return;
    canvas.current.width = image.current.naturalWidth;
    canvas.current.height = image.current.naturalHeight;
    draw();
    setTool("pencil");
  }
  function undo() {
    marks.current.pop();
    draw();
  }
  function commit() {
    if (!canvas.current || saving || !dirty) return;
    setSaving(true);
    canvas.current.toBlob((blob) => {
      if (!canvas.current) return;
      setSaving(false);
      if (!blob) return setError(t.failed);
      save(new File([blob], `${name.replace(/\.[^.]+$/, "")}.png`, { type: "image/png" }));
      close();
    }, "image/png");
  }
  useEffect(() => {
    if (!dirty) return;
    function guard(e: BeforeUnloadEvent) {
      e.preventDefault();
    }
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  return (
    <>
      <Dialog
        open
        width="lg"
        title={name}
        onClose={() => {
          if (!saving) {
            if (dirty) setConfirm(true);
            else close();
          }
        }}
        footer={
          tool ? (
            <>
              {Object.entries(tools).map(([key, Icon]) => {
                const mode = key as Tool;
                return (
                  <IconButton
                    key={mode}
                    aria-pressed={tool === mode}
                    disabled={saving}
                    variant={tool === mode ? "subtle" : "ghost"}
                    aria-label={t[mode]}
                    onClick={() => setTool(mode)}
                  >
                    <Icon size={16} />
                  </IconButton>
                );
              })}
              <IconButton disabled={!dirty || saving} aria-label={t.undo} onClick={undo}>
                <Undo2 size={16} />
              </IconButton>
              <Button variant="solid" disabled={!dirty} loading={saving} onClick={commit}>
                <span>{t.save}</span>
              </Button>
            </>
          ) : (
            <Button disabled={!ready} onClick={start}>
              <Pencil size={14} />
              <span>{t.mark}</span>
            </Button>
          )
        }
      >
        <img
          className="cmp-image"
          ref={image}
          hidden={!!tool}
          src={src}
          alt={name}
          onLoad={() => setReady(true)}
          onError={() => setError(t.fileMissing)}
        />
        <canvas
          ref={canvas}
          hidden={!tool}
          className="cmp-image"
          aria-label={t.mark}
          onPointerDown={(e) => {
            if (!tool || saving || e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            marks.current.push({ tool, points: [point(e)] });
            draw();
          }}
          onPointerMove={(e) => {
            const mark = marks.current.at(-1);
            if (mark && e.currentTarget.hasPointerCapture(e.pointerId)) {
              extendMark(mark, point(e));
              draw();
            }
          }}
        />
        {error && (
          <p className="cmp-error" role="alert">
            {error}
          </p>
        )}
      </Dialog>
      <Dialog
        open={confirm}
        title={t.unsavedImage}
        width="sm"
        onClose={() => setConfirm(false)}
        footer={
          <>
            <Button onClick={() => setConfirm(false)}>
              <span>{t.keepEditing}</span>
            </Button>
            <Button variant="solid" onClick={close}>
              <span>{t.discard}</span>
            </Button>
          </>
        }
      >
        {name}
      </Dialog>
    </>
  );
}
