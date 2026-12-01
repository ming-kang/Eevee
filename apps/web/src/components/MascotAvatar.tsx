import type { MascotId } from "../lib/mascot.ts";
import { MASCOT_AVATARS, workerAvatarUrl } from "../lib/mascot-assets.ts";

function MascotImg({ src, size }: { readonly src: string; readonly size: number }) {
  return (
    <img
      src={src}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      className="ev-mascot-avatar"
    />
  );
}

export function MascotAvatar({
  mascot,
  size = 16,
}: {
  readonly mascot: MascotId;
  readonly size?: number;
}) {
  return <MascotImg src={MASCOT_AVATARS[mascot]} size={size} />;
}

export function RouterAvatar({
  mascot,
  size = 16,
}: {
  readonly mascot: MascotId;
  readonly size?: number;
}) {
  return <MascotImg src={MASCOT_AVATARS[mascot]} size={size} />;
}

export function TicketAvatar({
  ticketId,
  mascot,
  size = 16,
}: {
  readonly ticketId: string;
  readonly mascot: MascotId;
  readonly size?: number;
}) {
  return <MascotImg src={workerAvatarUrl(ticketId, mascot)} size={size} />;
}

export function WorkerAvatar({
  workerId,
  mascot,
  size = 16,
}: {
  readonly workerId: string;
  readonly mascot: MascotId;
  readonly size?: number;
}) {
  return <MascotImg src={workerAvatarUrl(workerId, mascot)} size={size} />;
}
