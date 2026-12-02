import { createInterface, type Interface as ReadlineInterface } from "node:readline/promises";
import { Writable } from "node:stream";

export type PromptReader = {
  readonly rl: ReadlineInterface;
  question(query: string, signal: AbortSignal): Promise<string>;
  readSecretLine(query: string, signal: AbortSignal): Promise<string>;
  close(): void;
};

export function createPromptReader(
  stdin: NodeJS.ReadableStream,
  stdout: NodeJS.WritableStream,
  isTTY: boolean,
): PromptReader {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (muted) callback();
      else stdout.write(chunk, encoding, () => callback());
    },
  });
  const rl = createInterface({ input: stdin, output, terminal: isTTY });
  return {
    rl,
    question: (query, signal) => rl.question(query, { signal }),
    async readSecretLine(query, signal) {
      stdout.write(query);
      muted = true;
      try {
        return await rl.question("", { signal });
      } finally {
        muted = false;
        stdout.write("\n");
      }
    },
    close: () => rl.close(),
  };
}
