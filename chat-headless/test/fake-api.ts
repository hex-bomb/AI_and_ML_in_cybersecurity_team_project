import type {
  Attachment,
  Chat,
  ChatBotApi,
  ChatId,
  FaqItem,
  Message,
  Outgoing,
  StreamHandlers,
} from "../src/types";

export interface StreamCall {
  outgoing: Outgoing;
  handlers: StreamHandlers;
  settle: () => void;
}

export const createFakeApi = (
  options: { chats?: Chat[]; messages?: Message[]; faq?: FaqItem[] } = {},
) => {
  const streams: StreamCall[] = [];
  const aborted: ChatId[] = [];
  const answered: { chatId: ChatId; faqId: number }[] = [];
  const calls: string[] = [];
  const failures: {
    rate: Error | null;
    answer: Error | null;
    upload: Error | null;
  } = { rate: null, answer: null, upload: null };
  let uploads = 0;

  const api: ChatBotApi = {
    listChats: async ({ contextId }) => {
      calls.push(`listChats:${contextId}`);
      return options.chats ?? [];
    },
    getMessages: async (chatId) => {
      calls.push(`getMessages:${chatId}`);
      return options.messages ?? [];
    },
    createChat: async ({ contextId }) => {
      calls.push("createChat");
      return { id: "created", contextId, closed: false };
    },
    closeChat: async (chatId) => {
      calls.push(`closeChat:${chatId}`);
    },
    startStream: (outgoing: Outgoing, handlers: StreamHandlers) =>
      new Promise<void>((settle) => {
        calls.push(`stream:${outgoing.chatId}`);
        streams.push({ outgoing, handlers, settle });
      }),
    abort: (chatId) => {
      aborted.push(chatId);
      streams.find((call) => call.outgoing.chatId === chatId)?.settle();
    },
    abortAll: () => {
      for (const call of streams) call.settle();
    },
    dispose: () => {
      calls.push("dispose");
    },
    getFaqTree: async (contextId) => {
      calls.push(`faqTree:${contextId}`);
      return options.faq ?? [];
    },
    answerFaq: async (chatId, faqId) => {
      calls.push(`answerFaq:${faqId}`);
      if (failures.answer) throw failures.answer;
      answered.push({ chatId, faqId });
      return { chatId, text: "faq answer" };
    },
    rate: async () => {
      if (failures.rate) throw failures.rate;
    },
    unrate: async () => {},
    upload: async (file): Promise<Attachment> => {
      calls.push(`upload:${file.name}`);
      if (failures.upload) throw failures.upload;
      uploads += 1;
      return {
        id: `file-${uploads}`,
        name: file.name,
        size: file.size,
        type: file.type,
        url: `memory://${file.name}`,
      };
    },
  };

  return { api, streams, aborted, answered, calls, failures };
};

export const chat = (id: ChatId): Chat => ({
  id,
  contextId: "default",
  closed: false,
});

export const tick = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

export const flushScheduled = (tasks: (() => void)[]): void => {
  for (const task of tasks.splice(0)) task();
};
