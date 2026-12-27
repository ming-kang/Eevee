import type { RouterFileSource } from "@eevee/protocol";
import { type ReactNode, useEffect, useSyncExternalStore } from "react";
import type { RichMarkdownEnv } from "../rich-markdown.tsx";
import type { GenuiAccess, GenuiMessage } from "./access.ts";
import { genuiRuntime, loadGenui, subscribeGenui } from "./loader.ts";
import { Working } from "./working.tsx";

export type SurfaceProps = {
  readonly code: string;
  readonly closed: boolean;
  readonly index: number;
  readonly streaming: boolean;
  readonly access: GenuiAccess;
  readonly env: RichMarkdownEnv;
  readonly message?: GenuiMessage;
  readonly routerSource?: RouterFileSource;
  readonly source: ReactNode;
};

/** Shows one `genui` fence. The language and components load with the first block on the page. */
export function GenuiBlock(props: SurfaceProps) {
  const runtime = useSyncExternalStore(subscribeGenui, genuiRuntime);
  useEffect(() => void loadGenui(), []);
  if (runtime === "failed") return props.source;
  if (runtime && props.env.genui !== undefined) return <runtime.Surface {...props} />;
  return (
    <section className="genui-pending" aria-busy="true">
      <Working />
    </section>
  );
}
