import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createStore } from "effector";
import type {
  Chat as ChatRecord,
  FaqItem,
  Message,
  VoiceStatus,
} from "@hexbomb/chat-headless";
import {
  Avatar,
  Button,
  Callout,
  Chat,
  ChatList,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  IconButton,
  Markdown,
  Spinner,
  Stack,
  Text,
} from "juce-ui";
import type { ChatMessage } from "juce-ui";
import { A2ui } from "./a2ui";
import { bot, useChatSession, useStore, type ChatPrefill } from "./useChat";

const $noSuggestions = createStore<FaqItem[]>([]);
const $voiceIdle = createStore<VoiceStatus>("idle");
const $voiceEmpty = createStore("");
const $voiceNotStopping = createStore(false);
const $voiceNoProgress = createStore<{
  status: string;
  progress?: number;
} | null>(null);

function MicGlyph() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <rect
        x="9"
        y="3"
        width="6"
        height="11"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <path
        d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function StopGlyph() {
  return <span className="aurum-voice-rec" aria-hidden="true" />;
}

function chatTitle(chat: ChatRecord): string {
  const title = chat.title?.trim();
  if (title) return title;
  if (chat.createdAt) {
    const date = new Date(chat.createdAt);
    if (!Number.isNaN(date.getTime()))
      return `Чат от ${date.toLocaleDateString("ru-RU")}`;
  }
  return `Чат ${chat.id.slice(0, 6)}`;
}

function ChatPanel({ onClose }: { onClose: () => void }) {
  const messages = useStore(bot.$liveMessages);
  const chats = useStore(bot.$chats);
  const currentChatId = useStore(bot.$currentChatId);
  const streaming = useStore(bot.$isStreaming);
  const busy = useStore(bot.$isBusy);
  const suggestions = useStore(bot.$suggestions ?? $noSuggestions);
  const error = useStore(bot.$error);
  const [historyOpen, setHistoryOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const injectedVoice = useRef("");
  const [toolsEl, setToolsEl] = useState<HTMLElement | null>(null);
  const voiceStatus = useStore(bot.$voiceStatus ?? $voiceIdle);
  const voiceTranscript = useStore(bot.$voiceTranscript ?? $voiceEmpty);
  const voicePartial = useStore(bot.$voicePartial ?? $voiceEmpty);
  const voiceLoad = useStore(bot.$voiceLoadProgress ?? $voiceNoProgress);
  const voiceStopping = useStore(bot.$voiceStopping ?? $voiceNotStopping);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  // The mic belongs next to the attach button, inside the composer toolbar.
  useEffect(() => {
    const input = panelRef.current?.querySelector('input[type="file"]');
    setToolsEl(input?.parentElement ?? null);
  });
  const voiceActive =
    voiceStatus === "starting" ||
    voiceStatus === "recording" ||
    voiceStatus === "transcribing";

  // Chat keeps its own composer state, so the transcript is pushed through the
  // native setter React listens to. The user reviews the text before sending.
  useEffect(() => {
    if (!voiceTranscript) {
      injectedVoice.current = "";
      return;
    }
    if (voiceTranscript === injectedVoice.current) return;
    injectedVoice.current = voiceTranscript;
    const textarea = panelRef.current?.querySelector("textarea");
    if (textarea) {
      const setValue = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      const current = textarea.value.trim();
      setValue?.call(
        textarea,
        current ? `${current} ${voiceTranscript}` : voiceTranscript,
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.focus();
    }
    bot.voiceTranscriptCleared?.();
  }, [voiceTranscript]);

  useEffect(() => {
    if (!voiceLoad) return;
    const percent =
      typeof voiceLoad.progress === "number"
        ? Math.round(voiceLoad.progress)
        : null;
    if (voiceLoad.status === "ready" || (percent !== null && percent >= 100)) {
      setVoiceNotice("Модель распознавания готова");
      const timer = setTimeout(() => setVoiceNotice(null), 4000);
      return () => clearTimeout(timer);
    }
    setVoiceNotice(
      percent !== null
        ? `Загружаю модель распознавания: ${percent}%`
        : "Загружаю модель распознавания…",
    );
  }, [voiceLoad]);

  const send = (text: string) => {
    const value = text.trim();
    if (!value || busy) return;
    bot.messageSubmitted({ text: value });
  };

  const newChat = () => {
    bot.sessionClosed();
    bot.sessionOpened();
  };

  const byId = new Map(messages.map((message) => [message.id, message]));

  const toggleRating = (message: Message, rating: 1 | -1) => {
    if (message.rating === rating) {
      bot.unrateRequested?.({ chatId: message.chatId, messageId: message.id });
      return;
    }
    bot.rateRequested?.({
      chatId: message.chatId,
      messageId: message.id,
      rating,
    });
  };

  const uiMessages: ChatMessage[] = messages.map((message) => {
    const assistant = message.role === "assistant";
    const blocks = message.a2ui ?? [];
    const text = message.text.trim();
    const pending = assistant && !text && message.status === "streaming";

    return {
      id: message.id,
      role: message.role,
      content: assistant ? undefined : message.text,
      extra: assistant ? (
        <Stack gap="2">
          {text ? (
            <Markdown streaming={message.status === "streaming"}>
              {message.text}
            </Markdown>
          ) : null}
          {pending ? <Spinner /> : null}
          {blocks.length > 0 ? <A2ui blocks={blocks} onAction={send} /> : null}
        </Stack>
      ) : undefined,
      streaming: message.status === "streaming",
      error: message.status === "error",
      errorText: "Сообщение не отправлено",
    };
  });

  const messageActions = (message: ChatMessage) => {
    const raw = byId.get(message.id);
    if (!raw || raw.role !== "assistant") return null;

    return (
      <Stack direction="row" gap="1">
        <IconButton
          icon={raw.rating === 1 ? "thumbsUpFilled" : "thumbsUp"}
          label="Ответ полезен"
          size="xs"
          variant="plain"
          aria-pressed={raw.rating === 1}
          onClick={() => toggleRating(raw, 1)}
        />
        <IconButton
          icon={raw.rating === -1 ? "thumbsDownFilled" : "thumbsDown"}
          label="Ответ не полезен"
          size="xs"
          variant="plain"
          aria-pressed={raw.rating === -1}
          onClick={() => toggleRating(raw, -1)}
        />
      </Stack>
    );
  };

  const status = streaming
    ? "streaming"
    : error && !busy
      ? "error"
      : busy
        ? "submitted"
        : "ready";

  return (
    <>
      <div ref={panelRef} className="contents">
        <Chat
          messages={uiMessages}
          status={status}
          onSend={(payload) => send(payload.text)}
          onStop={() => {
            if (currentChatId) bot.cancelStreamRequested(currentChatId);
          }}
          onRetry={(id) => {
            const raw = byId.get(id);
            if (raw) bot.messageRetryRequested(raw.chatId);
          }}
          messageActions={messageActions}
          suggestions={suggestions.map((item) => item.question)}
          placeholder="Напишите сообщение…"
          emptyTitle="Здравствуйте"
          emptyText="Подберу автомобиль, рассчитаю финансирование или оценю ваш автомобиль по трейд-ин."
          header={
            <Stack gap="2" className="aurum-dock-head">
              <Stack direction="row" align="center" justify="between" gap="3">
                <Stack direction="row" align="center" gap="2">
                  <Avatar initials="A" size="s" />
                  <Text weight="medium">Aurum Concierge</Text>
                </Stack>
                <Stack direction="row" gap="1">
                  <IconButton
                    icon="refresh"
                    label="История чатов"
                    size="s"
                    variant="ghost"
                    onClick={() => setHistoryOpen(true)}
                  />
                  <IconButton
                    icon="close"
                    label="Закрыть чат"
                    size="s"
                    variant="ghost"
                    onClick={onClose}
                  />
                </Stack>
              </Stack>
              {error ? (
                <Callout
                  tone="error"
                  title="Ошибка"
                  action={{
                    label: "Скрыть",
                    onClick: () => bot.errorDismissed(),
                  }}
                >
                  {error.message}
                </Callout>
              ) : null}
              {voiceNotice ? (
                <Callout tone="info" role="status">
                  {voiceNotice}
                </Callout>
              ) : null}
              {(voiceStatus === "recording" ||
                voiceStatus === "transcribing") &&
              voicePartial ? (
                <Callout tone="note" title="Диктовка" role="status">
                  {voicePartial}
                </Callout>
              ) : null}
            </Stack>
          }
        />
        {toolsEl
          ? createPortal(
              <button
                type="button"
                className="aurum-voice"
                data-active={voiceActive ? "true" : undefined}
                disabled={voiceStopping}
                aria-pressed={voiceStatus === "recording"}
                aria-label={
                  voiceStopping
                    ? "Обрабатываю запись"
                    : voiceActive
                      ? "Остановить диктовку"
                      : "Диктовать голосом"
                }
                title={
                  voiceStopping
                    ? "Обрабатываю запись"
                    : voiceActive
                      ? "Остановить диктовку"
                      : "Диктовать голосом"
                }
                onClick={() => {
                  if (voiceStopping) return;
                  if (voiceActive) bot.voiceStopRequested?.();
                  else bot.voiceStartRequested?.();
                }}
              >
                {voiceStopping ? (
                  <Spinner size={16} />
                ) : voiceActive ? (
                  <StopGlyph />
                ) : (
                  <MicGlyph />
                )}
              </button>,
              toolsEl,
            )
          : null}
      </div>

      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent size="s">
          <DialogHeader>
            <DialogTitle>История чатов</DialogTitle>
          </DialogHeader>
          <ChatList
            chats={chats.map((chat) => ({
              id: chat.id,
              title: chatTitle(chat),
            }))}
            activeId={currentChatId}
            newChatLabel="Новый чат"
            emptyText="Сохранённых чатов пока нет"
            onSelect={(id) => {
              bot.chatSelected(id);
              setHistoryOpen(false);
            }}
            onCreate={() => {
              newChat();
              setHistoryOpen(false);
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

function ChatWidget({
  open,
  onOpenChange,
  prefill,
  enabled,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  prefill: ChatPrefill | null;
  enabled: boolean;
}) {
  useChatSession(enabled);
  const handled = useRef(0);

  useEffect(() => {
    if (!open || !enabled || !prefill || prefill.key === handled.current)
      return;
    handled.current = prefill.key;
    bot.messageSubmitted({ text: prefill.text });
  }, [open, enabled, prefill]);

  if (!enabled) return null;

  return (
    <div className={open ? "aurum-dock aurum-dock-open" : "aurum-dock"}>
      {open ? (
        <div className="aurum-dock-panel">
          <ChatPanel onClose={() => onOpenChange(false)} />
        </div>
      ) : (
        <Button iconLeft="user" onClick={() => onOpenChange(true)}>
          Консьерж
        </Button>
      )}
    </div>
  );
}

export { ChatWidget };
