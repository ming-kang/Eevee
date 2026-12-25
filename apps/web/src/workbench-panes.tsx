import { liveStateOf } from "@eevee/protocol";
import { MessageSquareText } from "lucide-react";
import { type CSSProperties, useCallback, useLayoutEffect, useRef } from "react";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { CHAT_MIN, NAV_MIN } from "./layout.ts";
import { navigation } from "./navigation.ts";
import { chatPlace, type Place } from "./place.ts";
import { useRouterConversation } from "./router-conversation.tsx";
import { Sash } from "./sash.tsx";
import { shortcutHint } from "./shortcuts.ts";
import { useStableLivePhase } from "./transcript-awareness.tsx";
import type { useWorkbenchLayout } from "./workbench-layout.ts";

type Layout = ReturnType<typeof useWorkbenchLayout>;

export function useWorkbenchPanes(
  layout: Layout,
  surface: Place["surface"],
  enter: (patch: Partial<Place>) => void,
  leave: (patch: Partial<Place>, inside: (place: Place) => boolean) => void,
) {
  const { mobile, navOverlays, chatOverlays } = layout;
  const navClosed = mobile || navOverlays ? surface !== "sidebar" : layout.navClosed;
  const chatClosed = mobile || chatOverlays ? surface !== "chat" : layout.chatClosed;
  const drawer =
    navOverlays && !navClosed ? "left" : chatOverlays && !chatClosed ? "right" : undefined;
  const nextFocus = useRef<string>(null);
  useLayoutEffect(() => {
    if (!nextFocus.current) return;
    document
      .querySelector<HTMLButtonElement>(`[data-pane-control="${nextFocus.current}"]`)
      ?.focus({ preventScroll: true });
    nextFocus.current = null;
  });

  const openNav = useCallback(() => {
    if (navOverlays || mobile)
      enter({ surface: "sidebar", fileFocus: navigation.current.place.fileFocus });
    else layout.openNav();
  }, [navOverlays, mobile, enter, layout.openNav]);
  const openChat = useCallback(() => {
    const { place } = navigation.current;
    if (chatOverlays || mobile) enter(chatPlace(place));
    else {
      if (place.surface === "sidebar") navigation.update({ surface: "center" });
      layout.openChat();
    }
  }, [chatOverlays, mobile, enter, layout.openChat]);

  const closeDrawer = useCallback(
    (side: "sidebar" | "chat") => {
      leave(
        { surface: "center", fileFocus: navigation.current.place.fileFocus },
        (place) => place.surface === side,
      );
    },
    [leave],
  );
  const dismissNav = useCallback(() => {
    if (!mobile) nextFocus.current = "left-open";
    if (navOverlays || mobile) closeDrawer("sidebar");
    else layout.closeNav();
  }, [mobile, navOverlays, closeDrawer, layout.closeNav]);
  const dismissChat = useCallback(() => {
    if (!mobile) nextFocus.current = "right-open";
    if (chatOverlays || mobile) closeDrawer("chat");
    else {
      if (navigation.current.place.surface === "chat")
        navigation.update({ surface: "center", message: undefined });
      layout.closeChat();
    }
  }, [mobile, chatOverlays, closeDrawer, layout.closeChat]);
  const toggleNav = useCallback(() => {
    if (!navClosed) return dismissNav();
    if (!mobile) nextFocus.current = "left-close";
    openNav();
  }, [navClosed, mobile, openNav, dismissNav]);
  const toggleChat = useCallback(() => {
    if (!chatClosed) return dismissChat();
    if (!mobile) nextFocus.current = "right-close";
    openChat();
  }, [chatClosed, mobile, openChat, dismissChat]);

  useEscapeLayer(!!drawer, drawer === "left" ? dismissNav : dismissChat);
  const style = {
    "--nav-width": `${layout.nav}px`,
    "--chat-width": `${layout.chat}px`,
    "--nav-drawer-width": `${layout.navDrawerWidth}px`,
    "--chat-drawer-width": `${layout.chatDrawerWidth}px`,
  } as CSSProperties;
  return {
    style,
    drawer,
    navClosed,
    chatClosed,
    openNav,
    openChat,
    dismissNav,
    dismissChat,
    toggleNav,
    toggleChat,
  };
}

export function Dividers({
  layout,
  dismissNav,
  dismissChat,
}: {
  layout: Layout;
  dismissNav: () => void;
  dismissChat: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {layout.nav > 0 && (
        <Sash
          side="left"
          label={t("Resize sidebar")}
          controls="workbench-sidebar"
          min={NAV_MIN}
          max={layout.navMax}
          width={layout.nav}
          preview={layout.previewNav}
          commit={layout.setNavWidth}
          collapse={dismissNav}
          reset={layout.resetNav}
          stop={layout.stopResize}
        />
      )}
      {layout.chat > 0 && (
        <Sash
          side="right"
          label={t("Resize chat")}
          controls="workbench-chat"
          min={CHAT_MIN}
          max={layout.chatMax}
          width={layout.chat}
          preview={layout.previewChat}
          commit={layout.setChatWidth}
          collapse={dismissChat}
          reset={layout.resetChat}
          stop={layout.stopResize}
        />
      )}
    </>
  );
}

export function ChatButton({
  unread,
  pendingQuestions,
  open,
}: {
  unread: boolean;
  pendingQuestions: number;
  open: () => void;
}) {
  const { t } = useI18n();
  const live = liveStateOf(useRouterConversation().view);
  const phase = useStableLivePhase(live);
  const presence =
    live?.run !== undefined && live.generation?.retry === undefined ? t(phase) : undefined;
  const waiting = pendingQuestions
    ? t("{count} pending questions", { count: pendingQuestions })
    : undefined;
  const notes = [waiting, unread ? t("New reply") : undefined, presence].filter(Boolean);
  return (
    <button
      type="button"
      className="icon open-chat"
      data-pane-control="right-open"
      aria-controls="workbench-chat"
      aria-label={[t("Open chat"), ...notes].join(" · ")}
      title={[shortcutHint(t("Open chat"), "chat"), ...notes].join("\n")}
      onClick={open}
    >
      <MessageSquareText aria-hidden="true" />
      {waiting ? (
        <span className="project-pending" aria-hidden="true">
          {pendingQuestions}
        </span>
      ) : unread ? (
        <span className="attention-dot" data-tone="reply" aria-hidden="true" />
      ) : (
        presence && <span className="ev-dot" aria-hidden="true" />
      )}
    </button>
  );
}
