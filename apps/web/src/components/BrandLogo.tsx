import { useMascot } from "../lib/mascot.ts";
import { MASCOT_LOGOS } from "../lib/mascot-assets.ts";

export function BrandLogo({ size = 20 }: { readonly size?: number }) {
  const { mascot } = useMascot();
  return (
    <img
      src={MASCOT_LOGOS[mascot]}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    />
  );
}
