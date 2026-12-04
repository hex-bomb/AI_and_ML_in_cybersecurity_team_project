import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { Store } from "effector";
import { createChatBot, createSseApi } from "@hexbomb/chat-headless";
import { botUrl } from "@/lib/api";

const api = createSseApi({
  baseUrl: botUrl,
  paths: {
    listChats: "/chats",
    chatMessages: "/chats/{chats_id}/messages",
    createChat: "/chats",
    closeChat: "/chats/{chats_id}",
    sendStream: "/chats/{chats_id}/messages/stream",
    faqTree: "/contexts/{contexts_id}/topics",
    faqAnswer: "/chats/{chats_id}/faq/{qa_pairs_id}",
    rate: "/chats/{chats_id}/messages/{messages_id}/rating",
  },
  actorId: () => localStorage.getItem("aurum.token") ?? undefined,
});

export const bot = createChatBot(api, {
  contextId: "main",
  describeError: (error) => {
    const message = error instanceof Error ? error.message : "";
    if (/permission|microphone|notallowed/i.test(message))
      return "Нет доступа к микрофону. Разрешите его в настройках браузера.";
    return "Не удалось связаться с консьержем. Проверьте соединение и попробуйте ещё раз.";
  },
  voice: {
    language: "ru",
    model: "onnx-community/whisper-small",
  },
});

export function useStore<T>(store: Store<T>): T {
  const subscribe = useCallback(
    (notify: () => void) => {
      const unsubscribe = store.watch(() => notify());
      return () => unsubscribe();
    },
    [store],
  );

  return useSyncExternalStore(
    subscribe,
    () => store.getState(),
    () => store.getState(),
  );
}

export type ChatPrefill = { text: string; key: number };

export function useChatSession(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    bot.sessionOpened();
    return () => bot.sessionClosed();
  }, [enabled]);
}

export function resetChatSession(): void {
  bot.sessionClosed();
  bot.contextChanged("main");
}
