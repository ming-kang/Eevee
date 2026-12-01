import { connectLocalEngine } from "@eevee/engine";
import type { AnswerInboxRequest } from "@eevee/protocol";
import type { Command } from "commander";
import { parseInboxId, parseNonEmpty, parseProjectIdFlag } from "../args.ts";
import { resolveProjectId, runEngineCommand, runStreamCommand } from "../command-helpers.ts";
import { formatInboxAnswered, formatInboxDismissed, formatInboxList } from "../format.ts";

export function registerInboxCommands(program: Command, env: NodeJS.ProcessEnv): void {
  const inboxCommand = program
    .command("inbox")
    .description("Inspect and respond to project Inbox items")
    .enablePositionalOptions()
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--all", "Include resolved (answered, dismissed, expired) items")
    .option("--watch", "Stream live Inbox updates")
    .option("--json", "Output JSON (or NDJSON with --watch)")
    .action(
      async (options: { project?: string; all?: boolean; watch?: boolean; json?: boolean }) => {
        const explicitProject = parseProjectIdFlag(options.project);
        const includeAll = options.all === true;

        if (!options.watch) {
          await runEngineCommand(
            env,
            options,
            async (client) => {
              const projectId = await resolveProjectId(client, explicitProject);
              const state = await client.getProjectState(projectId);
              const items = includeAll
                ? state.inbox
                : state.inbox.filter((item) => item.status === "pending");
              return { projectId, items };
            },
            (result) => formatInboxList(result.items, { includeAll }),
          );
          return;
        }

        const { client } = await connectLocalEngine(env);
        const projectId = await resolveProjectId(client, explicitProject);
        let lastSignature: string | undefined;

        await runStreamCommand(
          env,
          options,
          (streamClient, signal) => streamClient.streamProjectState(projectId, { signal }),
          (event) => {
            if (event.type === "state") {
              const items = includeAll
                ? event.state.inbox
                : event.state.inbox.filter((item) => item.status === "pending");
              const signature = JSON.stringify(items);
              if (signature === lastSignature) return;
              lastSignature = signature;
              console.log(formatInboxList(items, { includeAll }));
              console.log("---");
            } else if (event.type === "removed") {
              console.log(`[removed] Project ${event.projectId} was removed.`);
            } else if (event.type === "end") {
              const suffix = event.message ? `: ${event.message}` : "";
              console.log(`[end] ${event.reason}${suffix}`);
            }
          },
          (event) => {
            if (event.type !== "state") return event;
            const items = includeAll
              ? event.state.inbox
              : event.state.inbox.filter((item) => item.status === "pending");
            const signature = JSON.stringify(items);
            if (signature === lastSignature) return undefined;
            lastSignature = signature;
            return { type: "inbox", projectId, version: event.state.version, items };
          },
        );
      },
    );

  inboxCommand
    .command("answer")
    .description("Answer a pending Inbox item")
    .argument("<iid>", "Inbox item ID (e.g. inb-1)")
    .argument("[answers...]", "Answer(s) in question order, or response text")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--text <text>", "Free-text response (or single answer for a 1-question item)")
    .option("--json", "Output JSON")
    .action(
      async (
        rawIid: string,
        answers: string[],
        options: { project?: string; text?: string; json?: boolean },
      ) => {
        const parentOpts = inboxCommand.opts<{ project?: string; json?: boolean }>();
        const effectiveOptions = {
          ...options,
          project: options.project ?? parentOpts.project,
          json: options.json ?? parentOpts.json,
        };
        const inboxId = parseInboxId(rawIid, "inboxId");
        const explicitProject = parseProjectIdFlag(effectiveOptions.project);
        if (effectiveOptions.text !== undefined && answers.length > 0) {
          throw new Error("Cannot combine positional answers with --text");
        }
        if (effectiveOptions.text === undefined && answers.length === 0) {
          throw new Error("Provide answer(s) or --text <text>");
        }
        const text =
          effectiveOptions.text === undefined
            ? undefined
            : parseNonEmpty(effectiveOptions.text, "--text");

        await runEngineCommand(
          env,
          effectiveOptions,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            let input: AnswerInboxRequest;
            if (answers.length > 1) {
              input = { answers };
            } else {
              const state = await client.getProjectState(projectId);
              const existing = state.inbox.find((item) => item.id === inboxId);
              if (text !== undefined) {
                input =
                  existing !== undefined &&
                  existing.payload.kind === "question" &&
                  existing.payload.items.length === 1
                    ? { answers: [text] }
                    : { response: text };
              } else {
                const single = answers[0] ?? "";
                input =
                  existing !== undefined && existing.kind !== "question"
                    ? { response: single }
                    : { answers: [single] };
              }
            }
            return client.answerInbox(projectId, inboxId, input);
          },
          (response) => formatInboxAnswered(response.item),
        );
      },
    );

  inboxCommand
    .command("dismiss")
    .description("Dismiss a pending Inbox item and notify the Router")
    .argument("<iid>", "Inbox item ID (e.g. inb-1)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--json", "Output JSON")
    .action(async (rawIid: string, options: { project?: string; json?: boolean }) => {
      const parentOpts = inboxCommand.opts<{ project?: string; json?: boolean }>();
      const effectiveOptions = {
        ...options,
        project: options.project ?? parentOpts.project,
        json: options.json ?? parentOpts.json,
      };
      const inboxId = parseInboxId(rawIid, "inboxId");
      const explicitProject = parseProjectIdFlag(effectiveOptions.project);
      await runEngineCommand(
        env,
        effectiveOptions,
        async (client) => {
          const projectId = await resolveProjectId(client, explicitProject);
          return client.dismissInbox(projectId, inboxId);
        },
        (response) => formatInboxDismissed(response.item),
      );
    });
}
