import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  type ReactNode,
  useContext,
} from "react";

type Kids = { readonly children?: ReactNode };

export const flatten = (children: ReactNode): ReactNode[] =>
  Children.toArray(children).flatMap((child) =>
    isValidElement<Kids>(child) && child.type === Fragment
      ? flatten(child.props.children)
      : [child],
  );

const isWords = (node: ReactNode) =>
  (typeof node === "string" && node.trim() !== "") || typeof node === "number";

const Inline = createContext(false);
export const useInline = () => useContext(Inline);
export const InlineFlow = ({ children }: Kids) => <Inline value>{children}</Inline>;

/** Children of a list item or notice: one line of text when any child is text. */
export const Flow = ({ children }: Kids) => (
  <Inline value={flatten(children).some(isWords)}>{children}</Inline>
);

/** Stacks children, joining loose text with the inline elements next to it into one paragraph. */
export function Stack({
  children,
  paragraph: Paragraph,
  joins,
}: Kids & {
  paragraph: (props: Kids) => ReactNode;
  joins: ReadonlySet<unknown>;
}) {
  const parts: ReactNode[] = [];
  let line: ReactNode[] = [];
  const endLine = () => {
    if (line.some(isWords)) parts.push(<Paragraph key={`line-${parts.length}`}>{line}</Paragraph>);
    else parts.push(...line.filter((node) => typeof node !== "string"));
    line = [];
  };
  for (const node of flatten(children)) {
    if (!isValidElement(node) || joins.has(node.type)) line.push(node);
    else {
      endLine();
      parts.push(node);
    }
  }
  endLine();
  return <Inline value={false}>{parts}</Inline>;
}
