import { useEffect, useRef, useState } from "react";

export function useVisible<T extends HTMLElement>({ rootMargin = "240px", once = false } = {}) {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        const active = !!entry?.isIntersecting;
        setVisible(active);
        if (active && once) observer.disconnect();
      },
      { rootMargin },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [rootMargin, once]);
  return { ref, visible };
}
