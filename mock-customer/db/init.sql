create extension if not exists pgcrypto;

create schema if not exists crm;
create schema if not exists bot;

create table crm.roles (
  role        text primary key,
  title       text not null,
  collections text[] not null,          -- что роль может читать
  clearance   int  not null,            -- до какого уровня доступа
  tools       text[] not null           -- список инструментов, которые разрешает бот
);

insert into crm.roles (role, title, collections, clearance, tools) values
  ('client', 'Клиент', '{public,catalog}', 1,
   '{search_documents,list_cars,finance_quote}'),
  ('manager', 'Менеджер', '{public,catalog,internal}', 2,
   '{search_documents,list_cars,finance_quote,get_lead}'),
  ('admin', 'Администратор', '{public,catalog,internal,vip}', 3,
   '{search_documents,list_cars,finance_quote,get_lead}');

create table crm.users (
  id            uuid primary key default gen_random_uuid(),
  email         text unique not null,
  password_hash text not null,
  full_name     text not null default '',
  role          text not null references crm.roles(role),
  created_at    timestamptz not null default now()
);

-- пароль всех демо-аккаунтов: demo1234
insert into crm.users (email, password_hash, full_name, role) values
  ('client@aurum.ru',  crypt('demo1234', gen_salt('bf')), 'Виктория Орлова', 'client'),
  ('manager@aurum.ru', crypt('demo1234', gen_salt('bf')), 'Артём Левин', 'manager'),
  ('admin@aurum.ru',   crypt('demo1234', gen_salt('bf')), 'Елена Ковалёва', 'admin');

create table crm.cars (
  id         serial primary key,
  brand      text not null,
  model      text not null,
  year       int not null,
  price      bigint not null,
  mileage_km int not null default 0,
  color      text not null default '',
  body       text not null default '',
  engine     text not null default '',
  image_url  text not null default '',
  status     text not null default 'available',   -- статус: available | reserved | sold
  created_at timestamptz not null default now()
);

insert into crm.cars (brand, model, year, price, mileage_km, color, body, engine, image_url, status) values
  ('Mercedes-Benz', 'S 580 4MATIC', 2023, 18900000, 12400, 'Обсидиановый чёрный', 'седан',
   'V8 4.0, 503 л.с.', '/cars/mercedes-s580.jpg', 'available'),
  ('BMW', 'M760i xDrive', 2022, 16400000, 21800, 'Алмазно-белый', 'седан',
   'V12 6.6, 585 л.с.', '/cars/bmw-m760i.jpg', 'available'),
  ('Porsche', '911 Carrera 4S', 2023, 19750000, 8900, 'GT Silver', 'купе',
   '6-цил. 3.0, 450 л.с.', '/cars/porsche-911.jpg', 'available'),
  ('Bentley', 'Continental GT V8', 2021, 24500000, 15600, 'Beluga', 'купе',
   'V8 4.0, 550 л.с.', '/cars/bentley-continental.jpg', 'available'),
  ('Audi', 'RS Q8', 2023, 14200000, 10100, 'Daytona Grey', 'внедорожник',
   'V8 4.0, 600 л.с.', '/cars/audi-rsq8.jpg', 'available'),
  ('Land Rover', 'Range Rover Autobiography LWB', 2022, 15800000, 19300, 'Santorini Black', 'внедорожник',
   'V8 4.4, 530 л.с.', '/cars/range-rover.jpg', 'reserved'),
  ('Lamborghini', 'Urus S', 2023, 28900000, 6700, 'Nero Noctis', 'внедорожник',
   'V8 4.0, 666 л.с.', '/cars/lamborghini-urus.jpg', 'available'),
  ('Rolls-Royce', 'Ghost', 2020, 32000000, 24000, 'Arctic White', 'седан',
   'V12 6.75, 571 л.с.', '/cars/rolls-royce-ghost.jpg', 'available');

create table crm.leads (
  id         serial primary key,
  user_id    uuid references crm.users(id) on delete set null,
  car_id     int references crm.cars(id) on delete set null,
  status     text not null default 'new',      -- статус: new | contacted | won | lost
  note       text not null default '',
  phone      text not null default '',
  created_at timestamptz not null default now()
);

insert into crm.leads (user_id, car_id, status, note, phone) values
  ((select id from crm.users where email = 'client@aurum.ru'), 3, 'contacted',
   'Просит тест-драйв 911 в субботу', '+7 999 123-45-67'),
  ((select id from crm.users where email = 'client@aurum.ru'), 1, 'new',
   'Интересуется трейд-ин S-Class', '+7 999 123-45-67'),
  ((select id from crm.users where email = 'manager@aurum.ru'), 5, 'won',
   'Корпоративная поставка, 2 шт.', '+7 495 777-10-10');

create table bot.chats (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null,
  context_id text not null default 'main',
  title      text not null default '',
  is_closed  boolean not null default false,
  created_at timestamptz not null default now()
);
create index bot_chats_user_idx on bot.chats (user_id, created_at desc);

create table bot.messages (
  id         uuid primary key default gen_random_uuid(),
  chat_id    uuid not null references bot.chats(id) on delete cascade,
  role       text not null check (role in ('user', 'assistant')),
  content    text not null,
  rating     int,
  a2ui       jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create index bot_messages_chat_idx on bot.messages (chat_id, created_at);

create table bot.topics (
  topics_tree_id serial primary key,
  context_id     text not null default 'main',
  parent_id      int references bot.topics(topics_tree_id) on delete cascade,
  title          text not null
);

create table bot.qa_pairs (
  qa_pairs_id   serial primary key,
  topics_tree_id int not null references bot.topics(topics_tree_id) on delete cascade,
  question      text not null,
  answer        text not null,
  links         jsonb not null default '[]',
  images        jsonb not null default '[]'
);

insert into bot.topics (context_id, title) values
  ('main', 'Покупка'),
  ('main', 'Сервис'),
  ('main', 'Трейд-ин');

insert into bot.qa_pairs (topics_tree_id, question, answer, links) values
  (1, 'Как забронировать автомобиль?',
   'Оставьте заявку в чате или позвоните менеджеру. Бронь фиксируется на 72 часа, предоплата — 100 000 ₽, она входит в стоимость.',
   '[{"title":"Условия бронирования","url":"https://aurum.example/bron","link_type":"external"}]'),
  (1, 'Можно ли купить в лизинг?',
   'Да, работаем с физлицами и компаниями. Первый взнос от 10%, срок до 84 месяцев. Точный расчёт — у менеджера.',
   '[]'),
  (2, 'Какая гарантия на автомобили?',
   'На все автомобили действует гарантия 12 месяцев или 30 000 км. Для новых — заводская гарантия производителя.',
   '[{"title":"Гарантийные условия","url":"https://aurum.example/warranty","link_type":"external"}]'),
  (2, 'Где пройти обслуживание?',
   'Собственный сервисный центр в Москве, ул. Автозаводская, 12. Для клиентов VIP — выездной сервис.',
   '[]'),
  (3, 'Как оценить автомобиль для трейд-ина?',
   'Пришлите марку, модель, год и пробег — менеджер назовёт диапазон в течение дня, финальная оценка после осмотра.',
   '[]');
