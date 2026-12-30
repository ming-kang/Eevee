export type DiagramStage = {
  ready: Promise<void>;
  post: (data: { source: string; dark: boolean; library?: string }, port: MessagePort) => void;
  dispose: () => void;
};

export type DiagramDrawerOptions = {
  loadLibrary: () => Promise<string>;
  openStage: (nonce: string) => DiagramStage;
  makeNonce?: () => string;
  timeoutMs?: number;
  idleMs?: number;
};

export function randomNonce() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function isPng(data: unknown): data is Blob {
  return data instanceof Blob && data.type === "image/png" && data.size < 12_000_000;
}

export function createDiagramDrawer(options: DiagramDrawerOptions) {
  const makeNonce = options.makeNonce ?? randomNonce;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const idleMs = options.idleMs ?? 10_000;
  let stage: DiagramStage | undefined;
  let librarySent = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  function release() {
    stage?.dispose();
    stage = undefined;
    librarySent = false;
  }

  function draw(source: string, dark: boolean, signal: AbortSignal) {
    if (signal.aborted) return Promise.resolve(undefined);
    clearTimeout(idle);
    return new Promise<Blob | undefined>((resolve) => {
      let done = false;
      let transferred = false;
      const { port1, port2 } = new MessageChannel();
      const timer = setTimeout(fail, timeoutMs);

      function finish(image?: Blob) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", fail);
        port1.onmessage = null;
        port1.close();
        if (!transferred) port2.close();
        if (image) idle = setTimeout(release, idleMs);
        else release();
        resolve(image);
      }

      function fail() {
        finish();
      }

      signal.addEventListener("abort", fail, { once: true });
      port1.onmessage = ({ data }: MessageEvent) => finish(isPng(data) ? data : undefined);

      let target: DiagramStage;
      try {
        target = stage ?? options.openStage(makeNonce());
        stage = target;
      } catch {
        fail();
        return;
      }
      target.ready
        .then(() => (librarySent ? undefined : options.loadLibrary()))
        .then((library) => {
          if (done || signal.aborted) return;
          target.post({ source, dark, ...(library === undefined ? {} : { library }) }, port2);
          transferred = true;
          librarySent = true;
        })
        .catch(fail);
    });
  }

  return (source: string, dark: boolean, signal: AbortSignal) => {
    const next = queue.then(() => draw(source, dark, signal));
    queue = next.catch(() => release());
    return next;
  };
}
