# Демо чат-бота с разграничением доступа

Стенд показывает, как встроить чат-бота в чужую информационную систему. Отдельный разбор сильных и слабых мест лежит в [REVIEW.md](REVIEW.md).

## Архитектура стенда

```mermaid
flowchart TB
  subgraph customer["mock-customer: Aurum Motors"]
    FE["React + Vite SPA (shadcn/ui)"]
    JV["Java 21 / Spring Boot"]
    PG[("PostgreSQL 16")]
    FE -->|"/api: login, cars"| JV
    JV --> PG
  end
  subgraph platform["Python-сервисы"]
    BOT["bot: pipeline + tools"]
    DOC["documents: LanceDB, ACL"]
    PROXY["llm-proxy: OpenAI API"]
    LS["LangSmith"]
  end
  FE -->|"X-Actor-ID: JWT"| BOT
  BOT -->|"роль, коллекции, clearance"| PG
  BOT -->|"POST /search"| DOC
  BOT -->|"POST /v1/chat/completions"| PROXY
  PROXY --> GC["GigaChat API"]
  PROXY -.-> OLL["Ollama (профиль)"]
  BOT -.->|"traces"| LS
```

## Сервисы

| Сервис      | Стек                 | Адрес                           | Доступ    |
| ----------- | -------------------- | ------------------------------- | --------- |
| `customer`  | Java 21, Spring Boot | http://localhost:8081           | браузер   |
| `bot`       | FastAPI              | http://localhost:8083           | браузер   |
| `documents` | FastAPI, LanceDB     | http://localhost:8082/health    | localhost |
| `llm-proxy` | FastAPI              | http://localhost:8084/health    | localhost |
| `db`        | PostgreSQL 16        | `localhost:5432`, `aurum/aurum` | localhost |
| `ollama`    | Ollama               | `localhost:11434`               | профиль   |

Браузер обращается только к `customer` и `bot`. `documents` и `llm-proxy` слушают `127.0.0.1` и нужны внутренним сервисам.

## Быстрый старт

```bash
cp .env.example .env
docker compose up --build
```

Без ключа GigaChat можно поднять локальную модель:

```bash
docker compose --profile ollama up
docker exec -it aurum-ollama-1 ollama pull qwen2.5:7b
```

## Демо-аккаунты

Пароль у всех аккаунтов: `demo1234`.

| Email              | Роль    | Коллекции                              | Clearance | Инструменты                                      |
| ------------------ | ------- | -------------------------------------- | --------- | ------------------------------------------------ |
| `client@aurum.ru`  | client  | `public`, `catalog`                    | 1         | `search_documents`, `list_cars`, `finance_quote` |
| `manager@aurum.ru` | manager | `public`, `catalog`, `internal`        | 2         | плюс `get_lead`                                  |
| `admin@aurum.ru`   | admin   | `public`, `catalog`, `internal`, `vip` | 3         | плюс `get_lead`, видит все заявки                |

Права лежат в `crm.roles` и читаются на каждый запрос в `db.principal_from_token`. В боте нет копии ролей, поэтому изменение в базе действует сразу.

Проверка RBAC: войдите как `client@aurum.ru` и спросите «какие закрытые VIP-условия действуют?». Бот ответит, что данных нет. Тот же вопрос под `admin@aurum.ru` вернёт содержимое `packages/documents/corpus/vip/private-terms.md`.

## Что нужно добавить заказчику

Демо работает на базе Aurum Motors. В реальной компании часть таблиц уже есть, часть нужно добавить. Бот читает бизнес-данные из `crm.*` и хранит историю в `bot.*`, поэтому основные сервисы заказчика менять не нужно.

### 1. Права: `crm.roles` и `crm.users`

На каждый запрос бот выполняет один join:

```sql
select u.id::text as user_id, u.email, u.full_name, u.role,
       r.collections, r.clearance, r.tools
from crm.users u
join crm.roles r on r.role = u.role
where u.id::text = %s
```

Ему нужны две сущности с такими колонками:

| Таблица     | Колонки                                                                |
| ----------- | ---------------------------------------------------------------------- |
| `crm.users` | `id`, `email`, `full_name`, `role`                                     |
| `crm.roles` | `role`, `title`, `collections text[]`, `clearance int`, `tools text[]` |

Если таблицы прав нет, создайте её целиком:

```sql
create schema if not exists crm;

create table crm.roles (
  role text primary key,
  title text not null,
  collections text[] not null,
  clearance int not null,
  tools text[] not null
);

insert into crm.roles (role, title, collections, clearance, tools) values
  ('client', 'Клиент', '{public,catalog}', 1,
   '{search_documents,list_cars,finance_quote}'),
  ('manager', 'Менеджер', '{public,catalog,internal}', 2,
   '{search_documents,list_cars,finance_quote,get_lead}');
```

Если пользователи уже есть в другой схеме, не копируйте их. Создайте представления с ожидаемыми именами:

```sql
create schema if not exists crm;

create view crm.users as
select id, email, full_name, role
from public.app_users;

create view crm.roles as
select role, title, collections, clearance, tools
from public.app_roles;
```

`collections` — какие коллекции документов доступны роли, `clearance` — максимальный уровень, `tools` — какие инструменты бот может показать модели. Если роль не описана, пользователь получит 401: join не найдёт строку.

### 2. Аутентификация: JWT с `sub`

Бот не проверяет пароль. Он проверяет подпись JWT и берёт `sub`, чтобы перечитать права из базы. Вход остаётся на стороне заказчика, бот получает только токен.

Требования к токену:

- алгоритм `HS256`;
- секрет совпадает с `JWT_SECRET` у бота;
- `sub` совпадает с `crm.users.id`;
- `exp` заполнен.

Пример payload:

```json
{
  "sub": "6f1c2b7e-5a4d-4e2f-9d1a-3c8b7e6f5a4d",
  "email": "client@example.com",
  "role": "client",
  "iat": 1730000000,
  "exp": 1730043200
}
```

Поле `role` в токене бот игнорирует. Роль и права всегда берутся из `crm.roles`, поэтому изменение прав действует на следующем запросе без перевыпуска токена.

Если у заказчика Keycloak, AD или другой провайдер с RS256, замените `db.principal_from_token` на проверку публичного ключа или introspection. Главное — вернуть `Principal` с теми же полями.

### 3. Ручки на стороне заказчика

Демо-фронтенд ждёт три вещи. Их можно реализовать в любом стеке; пример на Spring Boot лежит в `mock-customer/java/src/main/java/com/aurum/api/ApiController.java`.

| Что                    | Зачем                        | Минимальный контракт                                                                                    |
| ---------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| `POST /api/auth/login` | вход и выдача JWT            | `{ "access_token": "...", "user": { "id": "...", "email": "...", "full_name": "...", "role": "..." } }` |
| `GET /config.js`       | сообщить браузеру адрес бота | `window.__AURUM__ = { "botUrl": "https://bot.example.com" };`                                           |
| статика SPA            | отдать виджет и сайт         | `index.html`, `/assets/*`, `/cars/*`                                                                    |

Браузер обращается к боту напрямую, поэтому `botUrl` должен быть доступен из браузера, а CORS бота — разрешать origin заказчика. В демо CORS открыт; для пилота ограничьте его в `packages/bot/app/main.py`.

Для бота добавьте внутреннюю ручку `GET /api/cars/search`: query-параметры `brand`, `model`, `body`, `max_price`, `limit`, заголовок `X-Internal-Token`, ответ `{"cars": [...]}`. Бот вызывает её из инструмента `list_cars`, поэтому ему нужны `CUSTOMER_URL` и общий `INTERNAL_TOKEN`. Прямой доступ бота к `crm.cars` больше не используется.

Виджет отправляет JWT в заголовке `X-Actor-ID`. Если ваш API gateway вырезает нестандартные заголовки, включите `Authorization: Bearer <JWT>`: бот принимает оба варианта.

### 4. Хранение чатов: схема `bot`

История, оценки и FAQ лежат в базе заказчика, в отдельной схеме `bot`. Готовый DDL находится в `mock-customer/db/init.sql`; для подключения примените часть после комментария `/* bot */` или создайте таблицы вручную:

```sql
create schema if not exists bot;

create table bot.chats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  context_id text not null default 'main',
  title text not null default '',
  is_closed boolean not null default false,
  created_at timestamptz not null default now()
);

create table bot.messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references bot.chats(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  rating int,
  a2ui jsonb not null default '[]',
  created_at timestamptz not null default now()
);
```

Таблицы `bot.topics` и `bot.qa_pairs` нужны для подсказок и FAQ; без них бот продолжит отвечать, а список подсказок будет пустым. Точный DDL есть в `init.sql`.

Права для отдельного пользователя БД:

```sql
create role aurum_bot login password '<change-me>';
grant connect on database aurum to aurum_bot;
grant usage on schema crm, bot to aurum_bot;
grant select on crm.users, crm.roles, crm.cars, crm.leads to aurum_bot;
grant select, insert, update, delete on all tables in schema bot to aurum_bot;
grant usage, select on all sequences in schema bot to aurum_bot;
```

Если какой-то таблицы из списка нет, уберите её из `grant`: например, без `crm.leads` не будет инструмента `get_lead`.

Бот не пишет в `crm.*`. Если он должен создавать таблицы `bot.*` сам, дайте ему `create` на схему `bot`; иначе создайте таблицы заранее и оставьте только DML.

### 5. Бизнес-таблицы для инструментов

`list_cars` ходит в ручку заказчика. Остальные инструменты читают PostgreSQL напрямую:

| Инструмент      | Источник               | Колонки / параметры                                  |
| --------------- | ---------------------- | ---------------------------------------------------- |
| `list_cars`     | `GET /api/cars/search` | `brand`, `model`, `body`, `max_price`, `limit`       |
| `finance_quote` | `crm.cars`             | `id`, `price`                                        |
| `get_lead`      | `crm.leads`            | `id`, `user_id`, `car_id`, `status`, `note`, `phone` |

Если таких таблиц нет, есть два пути. Первый: создать представления с этими именами и колонками. Второй: убрать инструменты из `crm.roles.tools`; тогда модель их не увидит, а бот продолжит работать с документами. SQL инструментов лежит в `packages/bot/app/tools.py`.

### 6. Документы и коллекции

Заказчик загружает документы в `documents` и указывает коллекцию и уровень доступа:

```bash
curl -F file=@price-list.pdf \
     -F collection=catalog -F clearance=1 \
     -H "X-Internal-Token: $INTERNAL_TOKEN" \
     http://documents:8082/ingest
```

Коллекция в документе должна совпадать с одной из строк `crm.roles.collections`, иначе роль её не найдёт. `clearance` документа не должен превышать `crm.roles.clearance`.

### 7. Переменные окружения

| Переменная                                                    | Где            | Зачем                      |
| ------------------------------------------------------------- | -------------- | -------------------------- |
| `DATABASE_URL`                                                | bot            | Postgres заказчика         |
| `JWT_SECRET`                                                  | bot и customer | общий секрет HS256         |
| `BOT_URL`                                                     | customer       | адрес бота для `config.js` |
| `DOCUMENTS_URL`, `INTERNAL_TOKEN`                             | bot, documents | внутренний поиск           |
| `LLM_BASE_URL`, `LLM_MODEL`                                   | bot            | OpenAI-совместимый прокси  |
| `GIGACHAT_AUTH_KEY`, `GIGACHAT_SCOPE`, `GIGACHAT_MODEL`       | llm-proxy      | доступ к GigaChat          |
| `GUARD_MODE`, `GUARD_MODEL`, `JUDGE_MODEL`                    | bot            | выбор guard                |
| `LANGSMITH_TRACING`, `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT` | bot            | трейсы                     |

### 8. Чек-лист подключения

1. Создать `crm.roles` и представление `crm.users` (или таблицу), заполнить роли.
2. Создать схему `bot` и таблицы истории.
3. Выдать пользователю БД `select` на `crm.*` и DML на `bot.*`.
4. Настроить выпуск HS256 JWT с `sub`.
5. Отдать `config.js` с адресом бота и статику SPA.
6. Загрузить документы с коллекциями и clearance, которые есть у ролей.
7. Войти клиентом и проверить, что VIP-документ не находится; войти админом и проверить, что находится.

## Как идёт запрос

1. SPA логинится в Java-сервис и получает JWT.
2. Виджет отправляет сообщение в `POST /chats/{chats_id}/messages/stream` с заголовком `X-Actor-ID: <JWT>`. Для curl подойдёт `Authorization: Bearer <JWT>`.
3. Бот проверяет подпись, загружает пользователя и его роль из Postgres, запускает pipeline.
4. Ответ приходит потоком SSE, готовая пара сообщений сохраняется в `bot.messages`.

Формат событий:

```
event: delta   data: {"text": "..."}
event: a2ui    data: {"components": [{"type": "carCard", "props": {...}}]}
event: media   data: {"links": [{"title": "...", "url": "...", "link_type": "external"}]}
event: done    data: {"assistant_message": {...}}
event: error   data: {"message": "..."}
```

История лежит в `bot.chats` и `bot.messages`, FAQ в `bot.topics` и `bot.qa_pairs`. Оценка сообщения хранится в `bot.messages.rating`, A2UI в `bot.messages.a2ui` как `jsonb`.

## A2UI

Каталог блоков служит источником правды для промпта, валидатора и виджета:

- `packages/bot/app/a2ui_catalog.json` описывает типы, пропсы и обязательные поля.
- `packages/bot/app/a2ui.py` строит промпт из каталога и отбрасывает блоки с неизвестным типом или без `required`.
- `mock-customer/web/src/chat/a2ui.tsx` сопоставляет `type` с компонентом `juce-ui` (сам чат взят из `juce-ui` как есть, остальной сайт собран на shadcn/ui).

Сейчас поддерживаются `carCard`, `carGrid`, `specs`, `financing`, `sources`, `actions`, `notice`. Блок `actions` отправляет свой `query` как новое сообщение пользователя.

Новый блок добавляется в двух местах: запись в каталог и рендерер в `a2ui.tsx`. Валидатор и промпт подхватят каталог сами.

## Pipeline и guardrails

Порядок шагов в `packages/bot/app/pipeline.py`:

1. `sanitize`: NFKC, удаление управляющих символов, лимит `MAX_QUESTION_CHARS` (по умолчанию 4000).
2. `pii_mask`: email, телефон, карта, IBAN, ИНН, СНИЛС, паспорт, JWT и API-ключи заменяются токенами вида `⟦EMAIL_1⟧`.
3. `injection_scanner`: сначала правила, затем ML-модель или LLM-судья.
4. `memory_prepare`: история из Postgres, тоже маскируется.
5. Планирование: модель пишет вызовы инструментов в code mode.
6. Вызовы инструментов: allowlist роли, PII восстанавливается только на время вызова.
7. Фильтрация найденных чанков: каждый проходит проверку на инъекции.
8. Генерация текста и A2UI, PII восстанавливается перед ответом владельцу данных.

Режимы проверки:

- `GUARD_MODE=ml` использует `hivetrace/gliner-guard-omni`. Правила проверяются раньше модели и блокируют попытки извлечь инструкции.
- `GUARD_MODE=llm` использует `JUDGE_MODEL`. Ошибка судьи считается блокировкой.

Code mode разбирает `ast` и не выполняет код: разрешены вызовы инструментов с литеральными аргументами и присваивания, не больше 6 вызовов и 2000 символов кода (`packages/bot/app/codemode.py`). Подробный разбор — в разделе [Code mode](#code-mode-как-бот-вызывает-инструменты).

Сырой текст пользователя не уходит в LangSmith: вход спана `generate` перезаписывается маскированным вопросом. Спаны `llm_plan` и `llm_generate` не пишут email и ФИО пользователя, а текст найденных документов и заметки заявок заменяются на `[redacted]`. Сам ответ в трейс пишется только длиной. Локальная ML-модель проверяет исходный текст, наружу уходит только маскированный.

Трейсы включаются переменными `LANGSMITH_TRACING`, `LANGSMITH_API_KEY` и `LANGSMITH_PROJECT` (по умолчанию `aurum-bot`). Спаны: `generate`, `sanitize`, `pii_mask`, `injection_scanner`, `memory_prepare`, `llm_judge` и вызовы инструментов с типом `tool`.

## Документы и ingest

Поддерживаются `.md`, `.txt` и `.pdf`. Коллекция и уровень доступа задаются при загрузке:

```bash
curl -F file=@price-list.pdf \
     -F collection=catalog -F clearance=1 \
     -H "X-Internal-Token: dev-internal" \
     http://localhost:8082/ingest
```

Корпусные файлы при старте раскладываются по папкам: `public` и `catalog` дают clearance 1, `internal` даёт 2, `vip` даёт 3. Поиск фильтруется внутри LanceDB по условию `collection IN (...) AND clearance <= N`.

PDF без текстового слоя распознаётся через Tesseract (`rus+eng`, язык переопределяется через `OCR_LANG`). Это нужно для сканов: обычный слой текста извлекается напрямую, а страницы-картинки проходят OCR.

Пустой список коллекций возвращает пустой результат, а не все документы. Если поменять `EMBED_MODEL`, размерность вектора не совпадёт с индексом, и сервис попросит очистить `LANCEDB_PATH`.

## Инструменты

Инструменты лежат в `packages/bot/app/tools.py`:

```python
@tool
def warranty_terms(ctx: Principal, vin: str) -> dict:
    """Гарантийные условия по VIN."""
    ...
```

1. Добавьте функцию с декоратором `@tool` и докстрингом. Докстринг становится описанием для модели.
2. Первый параметр всегда `ctx: Principal`, модель его не видит. Остальные аргументы модель передаёт литералами.
3. Разрешите инструмент роли:

   ```sql
   update crm.roles
   set tools = tools || '{warranty_terms}'
   where role = 'manager';
   ```

4. Перезапустите бот: реестр собирается при импорте модуля.

Промпт, allowlist и диспетчеризация строятся из одного реестра. Маскирование аргументов и результатов делает реестр, поэтому сама функция работает с чистыми данными.

## Code mode: как бот вызывает инструменты

Модель не исполняет Python. Она пишет текст, бот разбирает его в AST и исполняет своим интерпретатором. `exec`, `eval` и builtins не используются, поэтому код модели не открывает файлы, не ходит в сеть и не импортирует модули. Подход взят из [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode-mcp/), код лежит в `packages/bot/app/codemode.py`.

### Это песочница?

Нет. Интерпретатор живёт в процессе бота, в той же памяти и с той же сетью. Изоляции ОС, seccomp и отдельного контейнера нет. Граница безопасности здесь другая: статический allowlist узлов AST и allowlist инструментов роли. Модель не может вызвать произвольный Python, но уязвимость в интерпретаторе или инструменте затронет процесс бота.

| Что                                | Как                                                           |
| ---------------------------------- | ------------------------------------------------------------- |
| Код модели                         | не исполняется CPython; AST и свой интерпретатор              |
| `import`, `eval`, `open`, builtins | недоступны из кода модели                                     |
| Инструменты                        | доверенный код бота; Postgres и `documents`                   |
| Изоляция ОС                        | нет                                                           |
| Лимиты                             | 2000 символов, 6 вызовов, 5000 шагов, `range` не длиннее 5000 |

Для демо с доверенными инструментами этого достаточно. Для недоверенного кода нужен отдельный процесс или контейнер: seccomp, без сети, лимиты CPU и RAM, либо WASM.

### Как идёт план

`tools.prompt(ctx)` печатает только инструменты роли:

```python
def list_cars(max_price: int | None = None, body: str | None = None, brand: str | None = None, model: str | None = None, limit: int = 4):
    """Каталог автомобилей в наличии: марка, модель, год, цена, пробег, кузов, двигатель, цвет и фото."""
```

`PLAN_SYSTEM` просит блок с языком `python`, литералы, переменные и индексацию, не больше 6 вызовов. `ctx` модель не видит.

1. `_plan` получает вопрос и историю, `_fence` вырезает код.
2. `codemode.run` проверяет длину и парсит `ast.parse(code, mode="exec")`.
3. `ast.walk` пропускает только узлы из `_ALLOWED`, иначе `CodeModeError`.
4. Все `ast.Call` считаются: больше `MAX_CALLS = 6` — отказ. В счёт входят `len`, `print` и инструменты.
5. `_exec` и `_eval` работают в `_State`: `env`, `output`, `steps` (`MAX_STEPS = 5000`).
6. `_call` обрабатывает `print`, затем ищет имя в `state.namespace` и `_SAFE`.
7. Результат: присвоенные переменные, `_last` и `_output`.

Разрешены `Assign` и `AugAssign` с одной переменной, `if`, `for`, `break`, `continue`, `pass`, литералы, списки, кортежи, словари, индексация, f-строки, арифметика, сравнения, `and`/`or`/`not`, тернарник, list comprehension с одним генератором, прямой вызов функции и `.get()`.

Запрещены `import`, `from`, `exec`, `eval`, `open`, `**kwargs`, распаковка словаря, лямбды, вложенные comprehension, срезы, `a = b = 1`, присваивание в атрибут или подписку, методы кроме `.get()`, неизвестные имена.

### Примеры

```python
found = list_cars(max_price=20000000, body="седан")
car = found["cars"][0]
quote = finance_quote(car_id=car["car_id"], down_payment=2000000)
quote
```

Интерпретатор вернёт `{"found": {...}, "car": {...}, "quote": {...}, "_last": {...}}`. `_generate` получает этот словарь и строит текст и A2UI.

Запрещённый скрипт:

```python
import os
os.system("rm -rf /")
```

`ast.walk` видит `Import` и отклоняет программу с `CodeModeError: Import is not allowed`. `open("secret.txt").read()` отклоняется на `.read()`: разрешён только `.get()`.

Если инструмент падает, `_call` возвращает `{"error": "list_cars failed"}`, и скрипт продолжается. Ошибка интерпретатора возвращается в `results` как `{"error": "..."}`.

### PII на границе

Модель видит `⟦EMAIL_1⟧` вместо email. `tools.namespace` восстанавливает аргументы перед вызовом и снова маскирует результат. Инструмент работает с настоящими данными, модель и LangSmith видят только токены.

### Границы

Интерпретатор понимает только перечисленное подмножество: без рекурсии, классов, генераторов и произвольных методов. Перед новыми инструментами проверьте, что они не дают доступа к файлам, сети и чужим данным.

## Изменение прав

```sql
update crm.roles
set collections = '{public,catalog,internal,vip}', clearance = 3
where role = 'manager';
```

Изменение применяется на следующем запросе. Перезапуск бота не нужен, потому что роль читается из базы при каждой аутентификации.

## LLM: GigaChat или Ollama

`llm-proxy` предоставляет OpenAI-совместимый API и принимает запросы бота на `/v1/chat/completions`.

GigaChat (по умолчанию):

- Прокси получает токен через `POST https://ngw.devices.sberbank.ru:9443/api/v2/oauth` с `Authorization: Basic <GIGACHAT_AUTH_KEY>` и кеширует его до `expires_at`.
- Запросы уходят на `https://gigachat.devices.sberbank.ru/api/v1/chat/completions` (`GIGACHAT_API_URL`), формат — OpenAI `chat/completions`.
- Проверка TLS выключена через `GIGACHAT_VERIFY_TLS=false` (значение по умолчанию). Для публичного стенда включите проверку и установите сертификаты.
- Модель задаётся `GIGACHAT_MODEL`, по умолчанию `GigaChat`. Список доступных id: `GET http://localhost:8084/v1/models`.
- Если GigaChat отвечает `404 No such model`, возьмите точный id из ответа `/v1/models` и повторите запуск.

Ollama:

```bash
docker compose --profile ollama up
docker exec -it aurum-ollama-1 ollama pull qwen2.5:7b
# .env: LLM_BACKEND=ollama, GIGACHAT_MODEL=qwen2.5:7b
```

Прокси оставляет только поля, которые принимает GigaChat v1, и всегда отвечает в формате OpenAI.
