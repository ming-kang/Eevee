import { Minus, Plus } from "lucide-react";
import { Button, IconButton } from "../ui/index.ts";
import { usePreviewLabels } from "./labels.ts";

export function Zoom({
  scale,
  zoom,
  fit,
  min,
  max,
}: {
  scale: number;
  zoom: (by: number) => void;
  fit: () => void;
  min: number;
  max: number;
}) {
  const t = usePreviewLabels();
  return (
    <>
      <IconButton size="sm" title={t.zoomOut} disabled={scale <= min} onClick={() => zoom(0.8)}>
        <Minus size={15} />
      </IconButton>
      <Button size="sm" className="rich-percent" title={t.fit} aria-label={t.fit} onClick={fit}>
        {Math.round(scale * 100)}%
      </Button>
      <IconButton size="sm" title={t.zoomIn} disabled={scale >= max} onClick={() => zoom(1.25)}>
        <Plus size={15} />
      </IconButton>
    </>
  );
}
