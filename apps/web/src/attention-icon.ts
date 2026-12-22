import { useEffect } from "react";
import logo from "./assets/logo/eevee.svg?raw";

const DOT = '<circle cx="92" cy="28" r="26" fill="#E5484D" stroke="#fff" stroke-width="6"/>';
const marked = `data:image/svg+xml,${encodeURIComponent(logo.replace("</svg>", `${DOT}</svg>`))}`;

export function useAttentionIcon(active: boolean) {
  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link || !active) return;
    const plain = link.href;
    link.href = marked;
    return () => {
      link.href = plain;
    };
  }, [active]);
}
