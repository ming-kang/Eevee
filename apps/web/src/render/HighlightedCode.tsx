import { common, createLowlight } from "lowlight";
import { memo, type ReactNode } from "react";

const highlighter = createLowlight(common);
type Nodes = ReturnType<typeof highlighter.highlight>["children"];

function highlight(nodes: Nodes): ReactNode {
  let offset = 0;
  return nodes.map((node) => {
    if (node.type === "text") {
      offset += node.value.length;
      return node.value;
    }
    if (node.type !== "element") return null;
    const classes = node.properties.className;
    const key = offset++;
    return (
      <span key={key} className={Array.isArray(classes) ? classes.join(" ") : undefined}>
        {highlight(node.children)}
      </span>
    );
  });
}

export default memo(function HighlightedCode({
  text,
  language,
}: {
  text: string;
  language: string;
}) {
  if (!highlighter.registered(language)) return text;
  try {
    return highlight(highlighter.highlight(language, text).children);
  } catch {
    return text;
  }
});
