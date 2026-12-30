type ScrollPosition = Pick<HTMLElement, "scrollHeight" | "clientHeight" | "scrollTop">;

export function scrollEdges({ scrollHeight, clientHeight, scrollTop }: ScrollPosition) {
  const max = scrollHeight - clientHeight;
  const overflow = clientHeight > 0 && max > 1;
  return {
    overflow,
    above: overflow && scrollTop > 1,
    below: overflow && scrollTop < max - 1,
  };
}
