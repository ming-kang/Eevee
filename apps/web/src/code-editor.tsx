import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useEffectEvent, useRef } from "react";
import { editorSelections } from "./document-quote.ts";
import { useI18n } from "./i18n.tsx";

function editorLanguage(language: string): Promise<Extension> | undefined {
  switch (language) {
    case "css":
      return import("@codemirror/lang-css").then(({ css }) => css());
    case "html":
    case "xml":
      return import("@codemirror/lang-html").then(({ html }) => html());
    case "json":
      return import("@codemirror/lang-json").then(({ json }) => json());
    case "md":
    case "mdx":
    case "markdown":
      return import("@codemirror/lang-markdown").then(({ markdown }) => markdown());
    case "py":
    case "python":
      return import("@codemirror/lang-python").then(({ python }) => python());
    case "yaml":
    case "yml":
      return import("@codemirror/lang-yaml").then(({ yaml }) => yaml());
    case "js":
    case "javascript":
    case "ts":
    case "typescript":
      return import("@codemirror/lang-javascript").then(({ javascript }) =>
        javascript({ jsx: true, typescript: language === "ts" || language === "typescript" }),
      );
  }
}

const editorTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--ev-bg)", color: "var(--ev-fg)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--ev-font-mono)",
    fontSize: "var(--ev-code-size)",
    lineHeight: "1.65",
  },
  ".cm-content": { caretColor: "var(--ev-fg)", paddingBlock: "0.75rem" },
  ".cm-line": { paddingInline: "0.75rem" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--ev-subtle)",
    borderRight: "none",
    paddingLeft: "0.5rem",
    paddingRight: "0.25rem",
  },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "2.25rem", paddingRight: "0.5rem" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--ev-fg)" },
  ".cm-cursor": { borderLeftColor: "var(--ev-fg)" },
  ".cm-content ::selection": { backgroundColor: "var(--ev-accent-soft)" },
  ".cm-panels": {
    backgroundColor: "var(--ev-surface)",
    color: "var(--ev-fg)",
    borderColor: "var(--ev-border)",
  },
  ".cm-panel input, .cm-panel button": {
    background: "var(--ev-bg)",
    borderColor: "var(--ev-border)",
    color: "var(--ev-fg)",
    borderRadius: "4px",
  },
  ".cm-searchMatch": {
    backgroundColor: "var(--ev-accent-soft)",
    outline: "1px solid var(--ev-accent)",
  },
  ".cm-searchMatch-selected": { backgroundColor: "var(--ev-accent-soft)", outlineWidth: "2px" },
});

const syntax = syntaxHighlighting(
  HighlightStyle.define([
    {
      tag: [tags.keyword, tags.modifier, tags.processingInstruction],
      color: "var(--ev-ansi-magenta)",
    },
    { tag: [tags.string, tags.attributeValue, tags.inserted], color: "var(--ev-ansi-green)" },
    {
      tag: [tags.number, tags.bool, tags.atom, tags.typeName, tags.tagName],
      color: "var(--ev-ansi-blue)",
    },
    { tag: [tags.comment, tags.quote], color: "var(--ev-muted)", fontStyle: "italic" },
    { tag: [tags.heading, tags.strong], color: "var(--ev-accent)", fontWeight: "bold" },
    { tag: tags.emphasis, fontStyle: "italic" },
    { tag: tags.link, textDecoration: "underline" },
  ]),
);

const chineseSearch = {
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
};

export default function CodeEditor({
  value,
  onChange,
  onSave,
  language,
  label,
  disabled,
  hint = "",
  reveal,
}: {
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  language: string;
  label: string;
  disabled: boolean;
  hint?: string;
  reveal?: { start: number; end: number };
}) {
  const { locale } = useI18n();
  const parent = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(null);
  const editable = useRef(new Compartment());
  const initial = useEffectEvent(() => ({ value, disabled }));
  const save = useEffectEvent(onSave);
  const change = useEffectEvent(onChange);
  useEffect(() => {
    const element = parent.current;
    if (!element) return;
    const initialState = initial();
    const syntaxLanguage = new Compartment();
    const instance = new EditorView({
      parent: element,
      state: EditorState.create({
        doc: initialState.value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          history(),
          bracketMatching(),
          highlightSelectionMatches(),
          editorTheme,
          syntax,
          placeholder(hint),
          syntaxLanguage.of([]),
          initialState.value.includes("\r\n") && !/(?<!\r)\n/.test(initialState.value)
            ? EditorState.lineSeparator.of("\r\n")
            : [],
          EditorView.contentAttributes.of({ "aria-label": label }),
          EditorState.phrases.of(locale === "zh-CN" ? chineseSearch : {}),
          editable.current.of([
            EditorView.editable.of(!initialState.disabled),
            EditorState.readOnly.of(initialState.disabled),
          ]),
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                save();
                return true;
              },
            },
            ...searchKeymap,
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.transactions.some((tr) => tr.isUserEvent("sync"))) {
              change(update.state.sliceDoc());
            }
          }),
        ],
      }),
    });
    view.current = instance;
    editorSelections.set(element, () => {
      const { from, to } = instance.state.selection.main;
      if (from === to) return undefined;
      const doc = instance.state.doc;
      const last = doc.lineAt(to).from === to ? to - 1 : to;
      return {
        text: instance.state.sliceDoc(from, to),
        start: doc.lineAt(from).number,
        end: doc.lineAt(last).number,
      };
    });
    void editorLanguage(language)?.then(
      (extension) => {
        if (view.current === instance) {
          instance.dispatch({ effects: syntaxLanguage.reconfigure(extension) });
        }
      },
      () => undefined,
    );
    return () => {
      view.current = null;
      editorSelections.delete(element);
      instance.destroy();
    };
  }, [language, label, locale, hint]);
  useEffect(() => {
    const instance = view.current;
    if (instance && instance.state.sliceDoc() !== value) {
      instance.dispatch({
        changes: { from: 0, to: instance.state.doc.length, insert: value },
        userEvent: "sync",
      });
    }
  }, [value]);
  useEffect(() => {
    view.current?.dispatch({
      effects: editable.current.reconfigure([
        EditorView.editable.of(!disabled),
        EditorState.readOnly.of(disabled),
      ]),
    });
  }, [disabled]);
  const revealStart = reveal?.start;
  const revealEnd = reveal?.end;
  useEffect(() => {
    const instance = view.current;
    if (!instance || revealStart === undefined || revealEnd === undefined) return;
    const doc = instance.state.doc;
    const start = Math.max(1, Math.min(doc.lines, Math.min(revealStart, revealEnd)));
    const end = Math.max(start, Math.min(doc.lines, Math.max(revealStart, revealEnd)));
    const from = doc.line(start).from;
    const to = doc.line(end).to;
    instance.dispatch({
      selection: { anchor: from, head: to },
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
  }, [revealStart, revealEnd]);
  return <div className="document-editor" ref={parent} />;
}
