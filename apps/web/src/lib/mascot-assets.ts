import eeveeAvatar from "../assets/avatar/eevee.svg";
import espeonAvatar from "../assets/avatar/espeon.svg";
import flareonAvatar from "../assets/avatar/flareon.svg";
import glaceonAvatar from "../assets/avatar/glaceon.svg";
import jolteonAvatar from "../assets/avatar/jolteon.svg";
import leafeonAvatar from "../assets/avatar/leafeon.svg";
import sylveonAvatar from "../assets/avatar/sylveon.svg";
import umbreonAvatar from "../assets/avatar/umbreon.svg";
import vaporeonAvatar from "../assets/avatar/vaporeon.svg";
import eeveeLogo from "../assets/logo/eevee.svg";
import espeonLogo from "../assets/logo/espeon.svg";
import flareonLogo from "../assets/logo/flareon.svg";
import glaceonLogo from "../assets/logo/glaceon.svg";
import jolteonLogo from "../assets/logo/jolteon.svg";
import leafeonLogo from "../assets/logo/leafeon.svg";
import sylveonLogo from "../assets/logo/sylveon.svg";
import umbreonLogo from "../assets/logo/umbreon.svg";
import vaporeonLogo from "../assets/logo/vaporeon.svg";
import { type MascotId, workerMascot } from "./mascot.ts";

export const MASCOT_AVATARS: Readonly<Record<MascotId, string>> = {
  eevee: eeveeAvatar,
  espeon: espeonAvatar,
  flareon: flareonAvatar,
  glaceon: glaceonAvatar,
  jolteon: jolteonAvatar,
  leafeon: leafeonAvatar,
  sylveon: sylveonAvatar,
  umbreon: umbreonAvatar,
  vaporeon: vaporeonAvatar,
};

export const MASCOT_LOGOS: Readonly<Record<MascotId, string>> = {
  eevee: eeveeLogo,
  espeon: espeonLogo,
  flareon: flareonLogo,
  glaceon: glaceonLogo,
  jolteon: jolteonLogo,
  leafeon: leafeonLogo,
  sylveon: sylveonLogo,
  umbreon: umbreonLogo,
  vaporeon: vaporeonLogo,
};

export function workerAvatarUrl(workerId: string, mascot: MascotId): string {
  return MASCOT_AVATARS[workerMascot(workerId, mascot)];
}

export function applyMascotFavicon(mascot: MascotId): void {
  if (typeof document === "undefined") return;
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link === null) {
    link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/svg+xml";
    document.head.appendChild(link);
  }
  link.href = MASCOT_LOGOS[mascot];
}
