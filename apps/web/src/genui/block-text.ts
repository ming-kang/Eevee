export type BlockText = {
  /** The text a search counts matches in: the block before anyone touched it. */
  readonly initial: () => string;
  readonly current: () => string;
};

const texts = new WeakMap<Element, BlockText>();

export const setBlockText = (element: Element, text: BlockText) => void texts.set(element, text);
export const blockText = (element: Element) => texts.get(element);
