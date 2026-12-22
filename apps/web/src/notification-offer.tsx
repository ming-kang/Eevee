import { Bell, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  canOfferNotifications,
  closeNotificationOffer,
  requestNotifications,
} from "./attention.ts";
import { useI18n } from "./i18n.tsx";
import { showToast } from "./toast.tsx";

export function NotificationOffer({ working }: { working: boolean }) {
  const { t } = useI18n();
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    if (working && canOfferNotifications()) setOffered(true);
  }, [working]);
  if (!offered) return null;
  const close = () => {
    closeNotificationOffer();
    setOffered(false);
  };
  async function accept() {
    const result = await requestNotifications();
    close();
    if (result === "on") showToast("Notifications are on");
    else if (result === "blocked") showToast("Your browser is blocking notifications");
  }
  return (
    <section className="notification-offer" aria-label={t("System notifications")}>
      <Bell aria-hidden="true" />
      <span>{t("Get notified when the Router replies or needs an answer?")}</span>
      <button type="button" className="button" onClick={() => void accept()}>
        {t("Notify me")}
      </button>
      <button
        type="button"
        className="icon"
        aria-label={t("Not now")}
        title={t("Not now")}
        onClick={close}
      >
        <X />
      </button>
    </section>
  );
}
