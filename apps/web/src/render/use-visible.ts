import { useEffect, useRef, useState } from "react";

export function useVisible<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting), {
      rootMargin: "240px",
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { ref, visible };
}
