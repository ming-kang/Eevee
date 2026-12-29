import { FileMusic } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Fallback } from "./FilePreview.tsx";

type Props = { kind: "audio" | "video"; src: string; name: string; fallback: Fallback };

export default function MediaView({ kind, src, name, fallback }: Props) {
  const ref = useRef<HTMLMediaElement | null>(null);
  const [error, setError] = useState<MediaError>();
  useEffect(() => {
    const media = ref.current;
    if (!media) return;
    media.src = src;
    return () => {
      media.pause();
      media.removeAttribute("src");
      media.load();
    };
  }, [src]);
  if (error) return fallback(error.message);
  const Player = kind;
  return (
    <div className="rich-media">
      {kind === "audio" && <FileMusic aria-hidden="true" size={40} strokeWidth={1.3} />}
      <Player
        ref={(node) => {
          ref.current = node;
        }}
        controls
        preload="metadata"
        aria-label={name}
        onError={({ currentTarget }) => {
          if (currentTarget.error) setError(currentTarget.error);
        }}
      />
    </div>
  );
}
