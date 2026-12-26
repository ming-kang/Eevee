import { workspaceBaseName } from "@eevee/protocol";
import { ImageOff } from "lucide-react";
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { parseEeveeRef, splitDisplayPath } from "../eevee-links.ts";
import { useI18n } from "../i18n.tsx";
import { type RichMarkdownEnv, useRichMarkdown } from "../rich-markdown.tsx";
import type { SurfaceProps } from "./block.tsx";
import {
  createImageSources,
  type ImagePlace,
  type ImageSource,
  type ImageSources,
  samePlace,
} from "./image-sources.ts";
import { Body } from "./layout.tsx";
import type { GenuiProps } from "./props.ts";

const Sources = createContext<ImageSources | undefined>(undefined);
type Load = {
  readonly url?: string;
  readonly state: "busy" | "ready" | "failed";
  readonly size?: { readonly width: number; readonly height: number };
};
const NEAR = "400px";
const noSubscription = () => () => {};

export function BlockImages({
  env,
  routerEntryId,
  children,
}: Pick<SurfaceProps, "env" | "routerEntryId"> & { readonly children: ReactNode }) {
  const { projectId, workspaces, resolveFile } = env;
  const place: ImagePlace = { projectId, workspaces, routerEntryId };
  const [sources, setSources] = useState(() => createImageSources(place, resolveFile));
  const current = samePlace(sources.place, place)
    ? sources
    : createImageSources(place, resolveFile, sources);
  if (current !== sources) setSources(current);
  return <Sources value={current}>{children}</Sources>;
}

/** Closed Details and far-off parts of a long reply don't ask for their files yet. */
function useSource(link: string | undefined) {
  const sources = useContext(Sources);
  const frame = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near || !frame.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some(({ isIntersecting }) => isIntersecting)) setNear(true);
      },
      { rootMargin: NEAR },
    );
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [near]);
  useEffect(() => {
    if (near && link !== undefined) sources?.want(link);
  }, [near, link, sources]);
  const source = useSyncExternalStore(
    sources?.subscribe ?? noSubscription,
    (): ImageSource => (link === undefined ? null : sources?.read(link)),
  );
  return { frame, source, sources };
}

/** Names the file inside its workspace; never where that workspace is on the disk. */
function placeOf(link: string | undefined, source: ImageSource, env: RichMarkdownEnv | undefined) {
  const ref = source?.ref ?? (link === undefined ? undefined : parseEeveeRef(link));
  if (ref?.kind !== "file") return { name: "", dir: "" };
  if (!source) {
    const hint = ref.workspace === undefined ? "" : `?workspace=${ref.workspace}`;
    return splitDisplayPath(ref.path + hint);
  }
  const root = env && env.workspaces.length > 1 ? source.ref.workspace : undefined;
  return splitDisplayPath(root ? `${workspaceBaseName(root)}/${ref.path}` : ref.path);
}

/** Drawings may have a shape but no size, and would collapse unless they are given one. */
const sizeOf = ({ width, height } = { width: 0, height: 0 }) =>
  ({
    "--width": `${width || 300}px`,
    "--ratio": width && height ? width / height : 1,
  }) as CSSProperties;

export function Image({ src, alt }: GenuiProps<"Image">) {
  const { t } = useI18n();
  const env = useRichMarkdown();
  const { frame, source, sources } = useSource(src);
  const url = source?.url;
  const [load, setLoad] = useState<Load>({ url, state: "busy" });
  if (load.url !== url) setLoad({ url, state: "busy" });
  const [height, setHeight] = useState<number>();
  const state = source === undefined ? "failed" : load.url === url && source ? load.state : "busy";
  const seen = state === "ready" ? source : undefined;
  useEffect(() => (seen ? sources?.show(src, seen) : undefined), [seen, src, sources]);
  const { name, dir } = placeOf(src, source, env);
  const path = dir ? `${dir}/${name}` : name;

  return (
    <span className="genui-image" data-state={state} title={path}>
      <span
        ref={frame}
        className="genui-image-frame"
        aria-busy={state === "busy" || undefined}
        style={state === "busy" ? { minHeight: height } : undefined}
      >
        {state !== "ready" && (
          <span className="genui-image-note">
            {state === "failed" && <ImageOff aria-hidden="true" />}
            <span>
              {state === "failed" && <span>{alt}</span>}
              <small>{t(state === "failed" ? "Image unavailable" : "Loading…")}</small>
            </span>
          </span>
        )}
        {source && state !== "failed" && (
          <button
            key={url}
            type="button"
            disabled={state !== "ready"}
            onClick={() => env?.openFileRef(source.ref)}
          >
            <img
              src={url}
              alt={alt}
              loading="lazy"
              style={state === "ready" ? sizeOf(load.size) : undefined}
              onLoad={({ currentTarget }) => {
                const { naturalWidth, naturalHeight } = currentTarget;
                const size = { width: naturalWidth, height: naturalHeight };
                setLoad({ url, state: "ready", size });
                setHeight(frame.current?.clientHeight);
              }}
              onError={() => setLoad({ url, state: "failed" })}
            />
          </button>
        )}
      </span>
      <small className="genui-image-path">
        {dir && <span>{dir}/</span>}
        <span>{name}</span>
      </small>
    </span>
  );
}

export const Figure = ({ caption, children }: GenuiProps<"Figure">) => (
  <figure className="genui-figure">
    <div className="genui-stack">
      <Body>{children}</Body>
    </div>
    <figcaption>{caption}</figcaption>
  </figure>
);
