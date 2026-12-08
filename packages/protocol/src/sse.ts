export type SseEvent = {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
};

export async function* parseSseStream(
  body: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent> {
  if (body === null || signal?.aborted) return;

  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");

  let abortWaiter: (() => void) | undefined;
  const onAbort = () => {
    const waiter = abortWaiter;
    abortWaiter = undefined;
    waiter?.();
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  type ReadResult = Awaited<ReturnType<typeof reader.read>>;

  const readNext = (): Promise<ReadResult> => {
    if (signal === undefined) return reader.read();
    if (signal.aborted) return Promise.resolve({ done: true, value: undefined });
    return new Promise<ReadResult>((resolve, reject) => {
      let settled = false;
      abortWaiter = () => {
        if (settled) return;
        settled = true;
        resolve({ done: true, value: undefined });
      };
      reader.read().then(
        (result) => {
          if (settled) return;
          settled = true;
          abortWaiter = undefined;
          resolve(result);
        },
        (error) => {
          if (settled) return;
          settled = true;
          abortWaiter = undefined;
          reject(error);
        },
      );
    });
  };

  let isFirstChunk = true;
  let ignoreLeadingLf = false;
  let lineParts: string[] = [];
  let linePrefix = "";
  let eventName = "";
  let firstData: string | undefined;
  let extraData: string[] | undefined;
  let lastEventId: string | undefined;

  const processLine = (line: string): SseEvent | undefined => {
    if (line === "") {
      if (firstData === undefined) {
        eventName = "";
        return undefined;
      }
      const data = extraData === undefined ? firstData : `${firstData}\n${extraData.join("\n")}`;
      const event: SseEvent = {
        event: eventName || "message",
        data,
        ...(lastEventId === undefined ? {} : { id: lastEventId }),
      };
      eventName = "";
      firstData = undefined;
      extraData = undefined;
      return event;
    }

    if (line.charCodeAt(0) === 58) return undefined;

    const colonIndex = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIndex === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIndex);
      const valueStart = line.charCodeAt(colonIndex + 1) === 32 ? colonIndex + 2 : colonIndex + 1;
      value = line.slice(valueStart);
    }

    if (field === "data") {
      if (firstData === undefined) {
        firstData = value;
      } else {
        extraData ??= [];
        extraData.push(value);
      }
    } else if (field === "event") {
      eventName = value;
    } else if (field === "id") {
      if (!value.includes("\u0000")) lastEventId = value;
    }
    return undefined;
  };

  const finishLine = (tail: string): string => {
    if (lineParts.length > 0) {
      lineParts.push(tail);
      const line = lineParts.join("");
      lineParts = [];
      linePrefix = "";
      return line;
    }
    if (linePrefix.length > 0) {
      const line = linePrefix + tail;
      linePrefix = "";
      return line;
    }
    return tail;
  };

  function* scanText(raw: string): Generator<SseEvent> {
    let text = raw;
    if (isFirstChunk) {
      isFirstChunk = false;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    if (ignoreLeadingLf) {
      ignoreLeadingLf = false;
      if (text.charCodeAt(0) === 10) text = text.slice(1);
    }

    const len = text.length;
    if (len === 0) return;

    let start = 0;
    let nextLf = text.indexOf("\n", 0);
    let nextCr = text.indexOf("\r", 0);

    while (nextLf !== -1 || nextCr !== -1) {
      if (nextLf !== -1 && (nextCr === -1 || nextLf < nextCr)) {
        const emitted = processLine(finishLine(text.slice(start, nextLf)));
        if (emitted !== undefined) yield emitted;
        start = nextLf + 1;
        nextLf = text.indexOf("\n", start);
      } else {
        const emitted = processLine(finishLine(text.slice(start, nextCr)));
        if (emitted !== undefined) yield emitted;
        if (nextCr + 1 < len) {
          if (text.charCodeAt(nextCr + 1) === 10) {
            start = nextCr + 2;
            if (nextLf === nextCr + 1) nextLf = text.indexOf("\n", start);
          } else {
            start = nextCr + 1;
          }
        } else {
          ignoreLeadingLf = true;
          start = len;
          break;
        }
        nextCr = text.indexOf("\r", start);
      }
    }

    if (start < len) {
      const rem = text.slice(start);
      if (lineParts.length > 0) {
        lineParts.push(rem);
      } else if (linePrefix.length > 0) {
        lineParts = [linePrefix, rem];
        linePrefix = "";
      } else {
        linePrefix = rem;
      }
    }
  }

  try {
    while (!signal?.aborted) {
      const result = await readNext();

      if (signal?.aborted) break;

      if (result.done) {
        const trailing = decoder.decode();
        if (trailing.length > 0) {
          yield* scanText(trailing);
        }
        break;
      }

      if (result.value !== undefined) {
        const text = decoder.decode(result.value, { stream: true });
        yield* scanText(text);
      }
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    abortWaiter = undefined;
    signal?.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {}
  }
}
