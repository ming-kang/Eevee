import { ListTree } from "lucide-react";
import { createContext, type ReactNode, type RefObject, useContext, useRef, useState } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { useProjectRoute } from "../../router-store.ts";
import { Dialog, IconButton } from "../../ui/index.ts";
import { Collaboration, TaskAlert } from "./Collaboration.tsx";
import { type Context, Process } from "./Evidence.tsx";
import { Failure } from "./Notices.tsx";
import { currentExecution, type Execution, type routerDialogue } from "./router-dialogue.ts";
import { Thoughts } from "./Thoughts.tsx";
import type { ProcessRow } from "./timeline.ts";

type Dialogue = ReturnType<typeof routerDialogue>;
const Records = createContext<
  | {
      dialogue: Dialogue;
      open: (record: Execution) => void;
      active?: Execution;
      trigger: RefObject<HTMLButtonElement | null>;
    }
  | undefined
>(undefined);

function useTitle() {
  return pickLabel(useLocale(), "执行记录", "Execution log");
}

export function ExecutionRecords({
  dialogue,
  context,
  children,
}: {
  dialogue?: Dialogue;
  context: Context;
  children: ReactNode;
}) {
  const locale = useLocale();
  const title = useTitle();
  const route = useProjectRoute();
  const [opened, setOpened] = useState<{ route: typeof route; record: Execution }>();
  const trigger = useRef<HTMLButtonElement>(null);
  if (opened && opened.route !== route) setOpened(undefined);
  if (!dialogue) return children;
  const active = opened && currentExecution(dialogue, opened.record);
  const record = active ?? opened?.record;
  function close() {
    const button = trigger.current;
    setOpened(undefined);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) button?.focus({ preventScroll: true });
    });
  }
  return (
    <Records value={{ dialogue, active, trigger, open: (record) => setOpened({ route, record }) }}>
      {children}
      {record && (
        <Dialog open onClose={close} title={title} width="lg">
          <div className="ct-dialogue ct-records">
            {!active ? (
              <div className="ct-meta">
                {pickLabel(
                  locale,
                  "已离开当前加载范围，显示打开时的记录",
                  "Outside the loaded range. Showing the saved view.",
                )}
              </div>
            ) : (
              record.partial && (
                <div className="ct-meta">
                  {pickLabel(locale, "仅显示已加载的记录", "Showing loaded records only")}
                </div>
              )
            )}
            {record.rows.map((row) =>
              row.kind === "process" ? (
                <Process
                  key={row.key}
                  context={context}
                  row={row}
                  initiallyOpen={record.rows.length === 1}
                />
              ) : (
                <Failure key={row.key} context={context} row={row} connected={false} />
              ),
            )}
          </div>
        </Dialog>
      )}
    </Records>
  );
}

export function ExecutionAction({ rowKey }: { rowKey?: string }) {
  const title = useTitle();
  const records = useContext(Records);
  if (!records) return null;
  const record = rowKey ? records.dialogue.actions.get(rowKey) : records.dialogue.detached;
  if (!record?.rows.length) return null;
  return (
    <IconButton
      ref={record === records.active ? records.trigger : undefined}
      className="ct-execution"
      aria-label={title}
      aria-haspopup="dialog"
      size="sm"
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        records.open(record);
      }}
    >
      <ListTree size={14} aria-hidden="true" />
    </IconButton>
  );
}

export function RouterWork({
  row,
  context,
  reveal,
  partial,
}: {
  row: ProcessRow;
  context: Context;
  reveal?: number;
  partial: boolean;
}) {
  const dialogue = useContext(Records)?.dialogue;
  const tasks = dialogue?.alerts.get(row.key);
  const exchanges = dialogue?.collaborations.get(row.key);
  return (
    <>
      <Thoughts steps={row.steps} />
      {exchanges && <Collaboration steps={exchanges} rowKey={row.key} context={context} />}
      {row.category === "decision" || reveal !== undefined ? (
        <Process row={row} context={context} reveal={reveal} partial={partial} />
      ) : (
        tasks?.map((item) => <TaskAlert key={item.key} item={item} context={context} />)
      )}
    </>
  );
}
