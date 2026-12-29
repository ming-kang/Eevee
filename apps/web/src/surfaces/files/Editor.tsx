import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useEffectEvent, useRef } from "react";
import { useLocale } from "../../i18n.ts";
import { lineRange } from "./anchors.ts";
import { useLabels } from "./labels.ts";

function languageFor(path: string): Promise<Extension> | undefined {
  const suffix = path.split(".").at(-1)?.toLowerCase() ?? "";
  if (/^[cm]?[jt]sx?$/.test(suffix))
    return import("@codemirror/lang-javascript").then(({ javascript }) =>
      javascript({ jsx: suffix.endsWith("x"), typescript: suffix.includes("ts") }),
    );
  if (/^(?:md|markdown|mdx)$/.test(suffix))
    return import("@codemirror/lang-markdown").then(({ markdown }) => markdown());
  if (/^(?:htm|html|svg|xml)$/.test(suffix))
    return import("@codemirror/lang-html").then(({ html }) => html());
  if (suffix === "css") return import("@codemirror/lang-css").then(({ css }) => css());
  if (suffix === "py") return import("@codemirror/lang-python").then(({ python }) => python());
  if (suffix === "json") return import("@codemirror/lang-json").then(({ json }) => json());
  if (/^ya?ml$/.test(suffix)) return import("@codemirror/lang-yaml").then(({ yaml }) => yaml());
}
const highlights = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [tags.keyword, tags.modifier], color: "var(--fp-keyword)" },
    { tag: [tags.string, tags.attributeValue, tags.inserted], color: "var(--success)" },
    { tag: [tags.bool, tags.number, tags.typeName, tags.tagName], color: "var(--fp-blue)" },
    { tag: [tags.comment, tags.quote], color: "var(--text-tertiary)" },
    { tag: [tags.heading, tags.strong], color: "var(--accent)", fontWeight: "bold" },
    { tag: tags.link, textDecoration: "underline" },
  ]),
);
const chinese = {
  Find: "查找",
  Replace: "替换",
  next: "下一个",
  previous: "上一个",
  all: "全部",
  "match case": "区分大小写",
  regexp: "正则表达式",
  "by word": "全字匹配",
  replace: "替换",
  "replace all": "全部替换",
  close: "关闭",
  "Go to line": "跳转到行",
  go: "跳转",
  "current match": "当前匹配项",
  "on line": "位于行",
};
function lock(disabled: boolean) {
  return [EditorView.editable.of(!disabled), EditorState.readOnly.of(disabled)];
}
export default function Editor({
  path,
  text,
  disabled,
  line,
  change,
  save,
}: {
  path: string;
  text: string;
  disabled: boolean;
  line?: string;
  change: (text: string) => void;
  save: () => void;
}) {
  const t = useLabels();
  const locale = useLocale();
  const parent = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(null);
  const editable = useRef(new Compartment());
  const initial = useEffectEvent(() => ({ text, disabled }));
  const update = useEffectEvent(change);
  const submit = useEffectEvent(save);
  useEffect(() => {
    if (!parent.current) return;
    const start = initial();
    const language = new Compartment();
    const editor = new EditorView({
      parent: parent.current,
      state: EditorState.create({
        doc: start.text,
        extensions: [
          lineNumbers(),
          history(),
          bracketMatching(),
          highlightSelectionMatches(),
          highlights,
          language.of([]),
          editable.current.of(lock(start.disabled)),
          EditorView.lineWrapping,
          start.text.includes("\r\n") && !/(?<!\r)\n/.test(start.text)
            ? EditorState.lineSeparator.of("\r\n")
            : [],
          EditorState.phrases.of(locale === "zh-CN" ? chinese : {}),
          EditorView.contentAttributes.of({ "aria-label": t.edit }),
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                submit();
                return true;
              },
            },
            ...searchKeymap,
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.updateListener.of((event) => {
            if (event.docChanged) update(event.state.sliceDoc());
          }),
        ],
      }),
    });
    view.current = editor;
    editor.focus();
    void languageFor(path)?.then(
      (extension) => {
        if (view.current === editor) editor.dispatch({ effects: language.reconfigure(extension) });
      },
      () => undefined,
    );
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, [path, locale, t.edit]);
  useEffect(() => {
    view.current?.dispatch({ effects: editable.current.reconfigure(lock(disabled)) });
  }, [disabled]);
  useEffect(() => {
    const range = lineRange(line),
      editor = view.current;
    if (!range || !editor || range.start > editor.state.doc.lines) return;
    const from = editor.state.doc.line(range.start).from;
    const to = editor.state.doc.line(Math.min(editor.state.doc.lines, range.end)).to;
    editor.dispatch({
      selection: { anchor: from, head: to },
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
  }, [line]);
  return <div className="fp-editor" ref={parent} />;
}
