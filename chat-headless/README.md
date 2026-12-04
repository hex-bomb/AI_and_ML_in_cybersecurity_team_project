# @hexbomb/chat-headless

Headless-модель чат-бота на Effector. Без UI: состояние в сторах, действия через
события, транспорт подключается портом. Логика собирается из фабрик, которые
наслаиваются друг на друга.

```ts
import { createChatBot, createSseTransport } from "@hexbomb/chat-headless";

const api = createSseTransport({
  baseUrl: "https://api.example",
  actorId: () => currentUser?.actorId,
  paths: {
    listChats: "/chats",
    chatMessages: "/chats/{chats_id}/messages",
    createChat: "/chats",
    closeChat: "/chats/{chats_id}",
    sendStream: "/chats/{chats_id}/messages/stream",
    faqTree: "/contexts/{contexts_id}/topics",
    faqAnswer: "/chats/{chats_id}/faq/{qa_pairs_id}",
    rate: "/chats/{chats_id}/messages/{messages_id}/rating",
    upload: "/files",
  },
});

const bot = createChatBot(api, {
  contextId: "main",
  meta: { clientId: "c-42", botModel: "gpt-5" },
});

bot.sessionOpened();
bot.chatSelected("42");
bot.messageSubmitted({ text: "как войти в систему" });
```

`paths` держит все URL в одном месте. Запросы, таймауты, отмена и разбор
ответов общие для всех транспортов.

Модель создаётся один раз на виджет или приложение, вне рендера: `createChatBot`
строит Effector-юниты. На размонтировании вызовите `bot.dispose()`, он отменит
запросы, закроет сокет и снимет таймеры.

## `meta` для произвольных атрибутов

Всё, что не относится к домену чата (кто пользователь, какая модель отвечает,
локаль, отдел), едет в одной сумке `meta`. Отдельное поле на каждую фичу заводить
не нужно.

```ts
const bot = createChatBot<{ clientId: string; botModel: string }>(api, {
  meta: { clientId: "c-42" }, // сессия; можно менять на лету
});

bot.metaChanged({ botModel: "gpt-5-mini" });
bot.$meta; // Store<{ clientId: string; botModel: string }>

bot.messageSubmitted({ text: "hi", meta: { locale: "en" } }); // только это сообщение
```

`meta` сессии и патч сообщения попадают в `Outgoing.meta`. HTTP-транспорты сами
делают из неё заголовки: `{ clientId: "c-42" }` → `X-Chat-Client-Id: c-42`.
Формат меняется через `encodeMeta`, а явный `headers` всегда выигрывает.
WebSocket кладёт `meta` в кадр запроса полем `meta`. Токены и авторизацию держите
в `headers`.

Тип generic, по умолчанию
`Record<string, string | number | boolean | null | undefined>`, так что для
простых случаев его можно не указывать.

## Слои

```
core            сессии, список чатов, сообщения, контракт отправки, ошибки
withFaq         дерево вопросов, локальные подсказки, ответ из FAQ
withRating      оценка сообщений с оптимистичным обновлением и откатом
withStreaming   доставка: SSE, WebSocket или один HTTP-ответ
withAttachments файлы пользователя: загрузка и прикрепление к сообщению
withVoiceInput  микрофон → локальный Whisper в Web Worker → русский текст
```

Каждый слой получает предыдущий и возвращает его же с новыми юнитами:

```ts
import {
  createChatCore,
  withAttachments,
  withFaq,
  withRating,
  withStreaming,
} from "@hexbomb/chat-headless";

const core = createChatCore({ api });
const bot = withAttachments(
  withStreaming(withRating(withFaq(core, { api }), { api }), { api }),
  { api }
);
```

Слои, которые только добавляют сторы и события (rating, attachments, voice),
ставятся в любом порядке. `withFaq` обязан идти до `withStreaming`: оба забирают
хвост отправки, и при неверном порядке вы получите исключение на старте, а не
двойной ответ в проде. `createChatBot` включает FAQ, рейтинг и загрузку только
если транспорт их умеет; любой слой выключается через `layers: { faq: false }`.

### Пайплайн отправки

`core` сообщения не отправляет. Он кладёт оптимистичное сообщение в `$messages`
и эмитит `sendStage`. Подписчик доставляет сообщение и сообщает итог одним из
событий: `assistantReplied`, `replyFailed`, `replyCancelled`.

У каждого исходящего есть `clientId`, стабильный id сообщения. Повторная
отправка берёт тот же `clientId`, и дефолтный энкодер кладёт его в тело как
`client_id`, чтобы сервер отбросил дубль после ретрая по таймауту.
`Message.id` оптимистичного сообщения равен этому же `clientId`.

## React

React в пакет не входит и в зависимостях его нет. Совместимость строится на
обычном `effector-react`: юниты создаются один раз вне рендера, компонент читает
их через `useUnit`.

```tsx
import { useUnit } from "effector-react";

// один раз на приложение/виджет — НЕ в рендере
const bot = createChatBot(api, { contextId: "main" });

function Chat() {
  const messages = useUnit(bot.$messages);
  const busy = useUnit(bot.$isBusy);
  const submit = useUnit(bot.messageSubmitted);

  return <Composer disabled={busy} onSend={(text) => submit({ text })} />;
}
```

`useUnit` уже привязывает события и сторы к текущему scope. Прямой вызов
`bot.messageSubmitted(...)` в JSX scope теряет.

`$messages` отдаёт список текущего чата, а `$messagesByChat` сообщения всех
чатов сессии. Ответ, пришедший в фоновый чат, поэтому не теряется и появляется
сразу при возврате. В тестах через `fork({ values })` начальные сообщения задавайте
через `$messagesByChat` (`{ [chatId]: Message[] }`): `$messages` derived-стор, его
не переопределить.

- Для длинных чатов подписывайтесь на `$messages` и `$streamPreview` отдельно:
  `$liveMessages` на каждом кадре копирует весь список, чтобы дописать превью.
- Для SSR и параллельных тестов оберните дерево в `<Provider value={scope}>`:
  каждый scope получит собственное состояние (см. `test/react.test.tsx`).
- Бота в теле компонента не создавайте, иначе новые юниты на каждый рендер
  потекут. Модульный синглтон или ленивый `useRef`.

При размонтировании виджета вызывайте `bot.dispose()`. В `StrictMode` двойной
mount безопасен: `dispose` шлёт `sessionClosed`, а на следующем монтировании
вызовите `sessionOpened()` снова.

## Транспорты

Все три реализуют один `ChatBotApi`, поэтому `withStreaming` не знает, что именно
под ним. Обычный HTTP-ответ это поток из одного события `onDone`.

```ts
import {
  createHttpTransport,
  createSseTransport,
  createWebSocketTransport,
} from "@hexbomb/chat-headless";

const http = createHttpTransport({ baseUrl, paths });
const sse = createSseTransport({ baseUrl, paths });
const ws = createWebSocketTransport({
  baseUrl,
  paths,
  url: "wss://api.example/ws",
  reconnect: { attempts: 5, baseDelayMs: 500, maxDelayMs: 8000 },
});
```

Общие настройки: `baseUrl`, `paths`, `actorId`, `headers`, `timeoutMs`, `fetch`,
`encodeMeta`, `encodeMessage`, `parseReply`. У WebSocket ещё `url`, `protocols`,
`encode`, `decode`, `createSocket` (для тестов) и `reconnect`. У SSE отдельные
`connectTimeoutMs` и `idleTimeoutMs`: открытие потока и пауза между токенами не
делят лимит с обычным запросом, потому что 30 секунд тишины до первого токена это
нормальная генерация.

Что гарантирует слой запросов:

- `204` и пустое тело это успех для `closeChat`/`rate`/`unrate`. На эндпоинте,
  который обязан вернуть данные, пустое тело даёт `HttpError` об ошибке
  контракта, а не `undefined` в сторе.
- Таймаут и внешний `AbortSignal` объединяются.
- Отмена приходит как `HttpError` с `kind: "abort"` и `name: "AbortError"`,
  модель её как ошибку не показывает.
- SSE и WebSocket падают, если поток молчит дольше `timeoutMs`, так чат не
  остаётся «думающим» навсегда. Таймаут приходит с `kind: "network"`, поэтому
  виджет предлагает повтор и не считает его отменой. Connect-таймаут SSE тоже
  ошибка соединения: сообщение не помечается доставленным молча.
- Кадр WebSocket без `request_id`/`chats_id` доставляется, только когда в полёте
  ровно один запрос, иначе отбрасывается. Кадр с `request_id` завершённого
  запроса тоже отбрасывается и не уходит следующему запросу того же чата.
- Ответы проходят valibot-контракты, списки разбираются поштучно: один битый
  элемент не роняет всю историю. Если невалиден весь непустой список, это ошибка
  контракта, а не пустая история.
- `content: null` у медиа-ответа валидное сообщение, а не потерянная запись.
- `a2ui` проверяется по верхнему уровню (`type`, `props`); `props` это
  недоверенные данные, URL внутри него санитизирует виджет. URL в media и
  вложениях проверяются по allowlist протоколов после нормализации, поэтому
  `java\tscript:`, `da\tta:` и ведущие C0-символы отбрасываются.
- Медиа-событие SSE не теряется, если `done` пришёл с `assistant_message` без
  медиа.
- Финальный ответ понимает `{ text }`, `{ assistant_message }`,
  `{ assistant_media }` и «голое» сообщение одинаково во всех транспортах.
- SSE-поток завершается сразу после `done`/`error`, даже если сервер не закрыл
  соединение.

## Файлы

```ts
const bot = createChatBot(api, {
  attachments: {
    maxFiles: 3,
    maxBytes: 10 * 1024 * 1024,
    accept: ["image/", "application/pdf"],
  },
});

bot.attachmentAdded(files); // File[]
// пока bot.$isUploading — кнопку отправки лучше выключить
bot.messageSubmitted({ text: "" }); // ready-файлы прикрепятся сами
```

`withAttachments` проверяет размер, тип и количество на границе, загружает файлы
через `AttachmentApi.upload` и держит черновики в `$attachments`
(`uploading`/`ready`/`error`). Отправка во время загрузки ставит текст в очередь,
и он уходит вместе с готовыми файлами.

Черновики принадлежат чату: смена чата или контекста отменяет загрузки и их
очищает. После `sendStage` очищается всё, кроме упавших: файл, который не
загрузился, в сообщение не попал, поэтому остаётся видимым с ошибкой и
`uploadRetried`. Сообщение с файлами никогда не уходит в FAQ-шорткат, потому что
эндпоинт FAQ вложений не принимает.

## Голос

```ts
const bot = createChatBot(api, {
  voice: {
    language: "ru",
    model: "onnx-community/whisper-small",
    flushMs: 700,
  },
});

bot.voiceStartRequested();
bot.$voicePartial; // быстрый частичный текст на русском
bot.$voiceStatus; // idle | starting | recording | transcribing | error
bot.$voiceLoadProgress; // загрузка модели: { status, progress }
bot.voiceStopRequested();
bot.$voiceTranscript; // финальный текст
```

Запись идёт через `getUserMedia` и Web Audio, 16 кГц mono. Аудио режется на
сегменты и уходит в Web Worker, где transformers.js запускает Whisper. На сервер
ничего не отправляется.

Модель по умолчанию `onnx-community/whisper-small`, мультиязычная, не `.en`. Для
скорости берите `whisper-tiny`, для точности `whisper-large`. Веса скачиваются с
Hugging Face CDN при первом запуске и кешируются браузером. Воркер и загруженную
модель переиспользуют между включениями микрофона и освобождают на
`sessionClosed`/`dispose`.

Нужны HTTPS (или localhost), `getUserMedia` и Web Audio. Safari без AudioWorklet
переключается на ScriptProcessor. Воркер лежит в `dist/voice-worker.js`, внутри
transformers.js, и по умолчанию ищется рядом с точкой входа. Для нестандартного
бандлера или CommonJS передайте `workerUrl`/`workerFactory`.

## Ошибки

`$error` это `ChatFailure | null`:

```ts
interface ChatFailure {
  chatId: string | null; // к какому чату относится
  kind: "abort" | "network" | "contract" | "domain" | "unknown";
  message: string;
}
```

Отмены (`kind: "abort"`) в `$error` не попадают. Ошибка сбрасывается при смене
чата, контекста, сессии и по `errorDismissed()`. Ручные сообщения идут через
`errorReported(failure)`, повтор после сетевой ошибки через
`messageRetryRequested(chatId)`; состояние ретрая хранится на чат, и ответ в
другом чате его не стирает. Ответ 4xx кроме 429 приходит как `kind: "domain"`:
для виджета это «запрос отклонён», а не «нет сети», и повторять его не нужно.

## Сборка

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

Для разработки нужен Node 20.19+ / 22.12+ (требование Vite 7, dev-only).
