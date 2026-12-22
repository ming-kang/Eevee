import { useState } from "react";
import { useI18n } from "./i18n.tsx";
import type { ImageSize } from "./image-preview.tsx";

function Version({ label, url, missing }: { label: string; url?: string; missing: string }) {
  const [size, setSize] = useState<ImageSize>();
  const [failed, setFailed] = useState(false);
  return (
    <figure>
      <figcaption>
        {label}
        {size && !failed && (
          <span>
            {size.width} × {size.height}
          </span>
        )}
      </figcaption>
      {url && !failed ? (
        <img
          src={url}
          alt={label}
          onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) =>
            setSize({ width: naturalWidth, height: naturalHeight })
          }
          onError={() => setFailed(true)}
        />
      ) : (
        <p>{missing}</p>
      )}
    </figure>
  );
}

export function ImageDiff({ before, after }: { before?: string; after?: string }) {
  const { t } = useI18n();
  return (
    <div className="image-diff scroll">
      <Version label={t("Before")} url={before} missing={t("No earlier version")} />
      <Version label={t("After")} url={after} missing={t("Deleted")} />
    </div>
  );
}
