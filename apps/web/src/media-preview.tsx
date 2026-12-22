import { FileMusic } from "lucide-react";

export function MediaPreview({
  kind,
  url,
  name,
  failed,
}: {
  kind: "audio" | "video";
  url: string;
  name: string;
  failed: () => void;
}) {
  if (kind === "video")
    return (
      <div className="media-preview">
        {/* biome-ignore lint/a11y/useMediaCaption: workspace files carry no caption track. */}
        <video src={url} controls preload="metadata" aria-label={name} onError={failed} />
      </div>
    );
  return (
    <div className="media-preview">
      <FileMusic aria-hidden="true" />
      <p>{name}</p>
      {/* biome-ignore lint/a11y/useMediaCaption: workspace files carry no caption track. */}
      <audio src={url} controls preload="metadata" aria-label={name} onError={failed} />
    </div>
  );
}
