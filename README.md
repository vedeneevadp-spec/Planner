# Planner

Monorepo для Planner/Chaotika: React-клиент, Fastify API, shared contracts и
SQL-first схема PostgreSQL.

## Стек

- npm workspaces monorepo: `apps/web`, `apps/api`, `packages/contracts`
- Web: React 19.2, React Router DOM 7.18, Vite 8, TanStack Query 5, Dexie 4
- TypeScript 6 в strict mode; shared contracts на Zod 4
- API: Fastify 5.9, Kysely 0.29, PostgreSQL через `pg`, OpenAPI/Swagger UI
- Timeweb Managed PostgreSQL как production data store; Docker PostgreSQL локально
- Chaotika Auth: email/password, JWT, refresh tokens и password reset
- Mobile: installable PWA и Capacitor 8 native shell для iOS/Android
- Тесты: Vitest 4 для web, Node test runner для API, Playwright 1.61 для e2e
- Tooling: ESLint 9, Prettier 3, Husky, lint-staged, Knip, axe, bundle
  visualizer
- GitHub Actions CI, Dependency Review, CodeQL, OpenSSF Scorecard, Renovate

## Требования

- Node `26.13.0` LTS
- npm `12.2.1`
- Docker для локального Postgres

Версии Node зафиксированы в `.nvmrc` и `.node-version`.
`npm run toolchain:check` проверяет, что активны именно зафиксированный Node и
`packageManager` из `package.json`. Если npm пишет
`Unknown env config "min-release-age"`, в окружение попал неподдерживаемый npm
env config; перед project commands уберите `NPM_CONFIG_MIN_RELEASE_AGE`.

При обновлении Node/npm установите зафиксированные версии локально и в
окружении серверной сборки, затем выполните `npm run toolchain:check`.
Deploy проверяет точное совпадение обеих версий до установки зависимостей;
слияние PR само по себе не обновляет runtime сервера.

Официальная Linux-сборка Node 26 требует системную библиотеку `libatomic`.
Ее наличие нужно проверить при отдельном обновлении серверного runtime
([release notes Node 26.13.0](https://nodejs.org/en/blog/release/v26.13.0)).

Для зависимости `xcode` из Capacitor CLI используется проверенный override
`uuid` версии `11.1.1`. Renovate ограничивает только этот override веткой
11.x. Переход на `uuid` 12+ требует отдельной проверки загрузки ESM из
`xcode`, операций с Xcode-проектом, синхронизации Capacitor и сборки iOS.

## Быстрый запуск

Локальный Postgres:

```bash
npm run toolchain:check
npm ci
npm run dev:local
```

`npm run dev:local` поднимает Docker Postgres, применяет миграции, обновляет
dev seed и запускает API на `http://127.0.0.1:3001` вместе с web через Vite
на `http://127.0.0.1:5173`. Значения для web можно взять из
`apps/web/.env.example`; без `.env` клиент использует локальный API по
умолчанию. Production runtime использует Timeweb PostgreSQL и Chaotika Auth.

Локальный Docker Compose запускает PostgreSQL 19 с отдельным томом
`planner-postgres-19-data`. При первом запуске в нём создаётся пустая база.
Чтобы перенести локальные данные с версии 18, до переключения образа
сохраните дамп работающей базы через `pg_dump -Fc` из контейнера PostgreSQL 18
вместе с правами доступа. Запустите новый контейнер через `npm run db:up`,
создайте в новом кластере роли из старой базы и восстановите дамп через
`pg_restore` до первого запуска `npm run dev:local`. Исходные данные
остаются в томе `planner-postgres-18-data`.

## Основные скрипты

Полный список находится в `package.json`.

| Команда                                                 | Назначение                                                  |
| ------------------------------------------------------- | ----------------------------------------------------------- |
| `npm run dev:local`                                     | Postgres + migrations + seed + API + web для разработки     |
| `npm run dev` / `npm run start`                         | dev-сервер web-приложения                                   |
| `npm run preview`                                       | preview production-сборки web                               |
| `npm run dev:api`                                       | API в watch-режиме                                          |
| `npm run dev:api:postgres`                              | API с локальным Docker Postgres                             |
| `npm run start:api`                                     | единичный запуск API                                        |
| `npm run smoke:api:prod`                                | production-mode smoke API против локального Postgres        |
| `npm run smoke:mcp`                                     | smoke ChatGPT MCP/OAuth connector flow                      |
| `npm run db:up` / `npm run db:down`                     | поднять/остановить локальный Postgres                       |
| `npm run db:backup`                                     | снять `pg_dump` backup в `backups/` или `DB_BACKUP_DIR`     |
| `npm run backup:create`                                 | создать DB + asset backup set и отправить его в Restic      |
| `npm run backup:verify`                                 | проверить manifest, checksums и структуру dump              |
| `npm run backup:prune`                                  | применить local/offsite retention                           |
| `npm run backup:restore-drill`                          | восстановить backup в изолированной одноразовой базе        |
| `npm run backup:restore-db:check`                       | проверить production role для пользовательского restore     |
| `npm run db:migrations:check`                           | проверить порядок и имена SQL-миграций                      |
| `npm run db:migrate` / `npm run db:seed`                | применить миграции и dev seed локально                      |
| `npm run db:security:check`                             | проверить RLS/security-инварианты PostgreSQL                |
| `npm run db:security:repair`                            | снять drift grants с внутренних app-таблиц                  |
| `npm run db:setup`                                      | `db:up` + migrations + seed                                 |
| `npm run task-reminders:worker`                         | отдельный long-running worker напоминаний задач и заботы    |
| `npm run toolchain:check`                               | проверить pinned Node/npm перед quality gates               |
| `npm run actionlint`                                    | проверить GitHub Actions workflow через actionlint          |
| `npm run lint` / `npm run lint:fix`                     | ESLint                                                      |
| `npm run deadcode`                                      | диагностический Knip-отчет без падения процесса             |
| `npm run deadcode:strict`                               | строгий Knip-прогон, включен в CI                           |
| `npm run format:check` / `npm run format`               | Prettier                                                    |
| `npm run typecheck`                                     | typecheck web, contracts и API                              |
| `npm run test:web:run` / `npm run test:api`             | web/API тесты                                               |
| `npm run test:api:postgres`                             | Postgres/RLS integration-тесты API                          |
| `npm run test:e2e`                                      | Playwright smoke web + API auth/tasks                       |
| `npm run test:e2e:a11y`                                 | Playwright + axe smoke для blocking a11y regressions        |
| `npm run test:run`                                      | web + API тесты                                             |
| `npm run coverage`                                      | web + API + Postgres hotspot coverage                       |
| `npm run openapi:check`                                 | контрактная проверка `/api/openapi.json`                    |
| `npm run audit:prod`                                    | audit runtime-зависимостей без dev tooling                  |
| `npm run audit:dev-tooling`                             | контроль известных dev-only audit исключений                |
| `npm run build`                                         | production-сборка web                                       |
| `npm run build:analyze`                                 | production-сборка web + `tmp/web-bundle-stats.html`         |
| `npm run mobile:sync`                                   | production build web + sync в `ios/` и `android/`           |
| `npm run mobile:release -- --api-url=...`               | подготовить и при флагах собрать native release             |
| `npm run mobile:release:rustore -- --api-url=...`       | собрать универсальный APK для RuStore                       |
| `npm run mobile:publish:rustore:dry-run`                | проверить APK, версию, заметки и доступ без загрузки        |
| `npm run mobile:publish:rustore -- --confirm=...`       | отправить APK на модерацию с автопубликацией                |
| `npm run mobile:publish:rustore:status`                 | прочитать статусы версий в RuStore                          |
| `npm run mobile:release:rustore:arm64 -- --api-url=...` | собрать signed arm64-only APK для реального телефона        |
| `npm run mobile:release:rustore:aab -- --api-url=...`   | собрать signed AAB для RuStore                              |
| `npm run mobile:assets`                                 | пересобрать нативные icons/splash из `assets/logo.png`      |
| `npm run mobile:open:ios` / `mobile:open:android`       | открыть нативный проект в Xcode / Android Studio            |
| `npm run mobile:doctor`                                 | проверить состояние Capacitor toolchain                     |
| `npm run mobile:ci-check`                               | проверить app id, версии и PWA/mobile config                |
| `npm run mobile:android:test`                           | запустить Android unit-тесты через Gradle                   |
| `npm run mobile:android:assemble`                       | собрать Android debug APK smoke через Gradle                |
| `npm run mobile:android:ci`                             | sync web в Android + unit-тесты + debug assemble            |
| `npm run build:budget`                                  | проверить initial web bundle budget после `build`           |
| `npm run check`                                         | lint + typecheck + tests                                    |
| `npm run ci`                                            | audit + check + Knip + coverage + OpenAPI + build           |
| `npm run release:check`                                 | `ci` + Android sync/tests/debug assemble/budget             |
| `npm run deploy:prod`                                   | production deploy на текущий VPS                            |
| `npm run notify:telegram -- --to=personal --text=...`   | отправить сводку или APK в Telegram (`--dry-run`)           |
| `npm run version:check`                                 | сверить версию в package.json, Android, iOS и release notes |
| `npm run version:set -- --version=X.Y.Z --build=N`      | сменить версию приложения во всех местах сразу              |

`npm run test:e2e` по умолчанию поднимает отдельные API и web-серверы на
`E2E_API_PORT`/`E2E_WEB_PORT` и падает, если порт уже занят. Переиспользование
запущенных серверов включается явно через `E2E_REUSE_EXISTING_SERVER=1`.

### Quality guardrails

- `npm run deadcode` использует Knip как диагностический non-blocking отчет по
  unused files, dependencies, unlisted и unresolved imports.
- `npm run actionlint` скачивает pinned `rhysd/actionlint` binary, проверяет
  checksum и lint-ит `.github/workflows` без добавления runtime dependency.
- `npm run deadcode:strict` запускает тот же guard в blocking mode и включен в
  `npm run ci`.
- `npm run coverage` проверяет web coverage hotspots и backend hotspots для
  обычного API и Postgres repository paths. API-отчеты пишутся в
  `coverage/api-coverage.txt` и `coverage/api-postgres-coverage.txt`.
- `npm run build:analyze` включает `rollup-plugin-visualizer` через
  `ANALYZE_BUNDLE=1` и пишет отчет в `tmp/web-bundle-stats.html`. CI сохраняет
  этот HTML как artifact `web-bundle-stats`.
- `npm run test:e2e:a11y` запускает Playwright smoke с axe и блокирует только
  `serious`/`critical` violations на auth shell и основных authenticated
  маршрутах.
- Renovate настроен в `renovate.json`; `.github/dependabot.yml` удален, чтобы
  после подключения Renovate app не было дублирующихся dependency PRs. Сам app
  подключается в настройках GitHub репозитория.
- `.github/workflows/security.yml` добавляет Dependency Review для PR, CodeQL и
  OpenSSF Scorecard. Для private repo CodeQL/Scorecard не блокируют workflow,
  если code scanning недоступен.

### Android arm64-only APK

Universal APK включает native-библиотеки под все ABI, поэтому с ONNX Runtime
получается сильно тяжелее. Для установки на реальный современный Android-телефон
собирайте signed APK только под `arm64-v8a`:

```bash
npm run mobile:release:rustore:arm64 -- --api-url=https://chaotika.ru
```

Артефакт:

```text
android/app/build/outputs/apk/release/app-release.apk
```

Эта сборка не подходит для x86/x86_64 эмуляторов и старых 32-bit устройств. Для
магазина с ABI split delivery используйте AAB:
`npm run mobile:release:rustore:aab -- --api-url=https://chaotika.ru`.

## Структура

```text
apps/
  web/         React/Vite клиент
  api/         Fastify API и backend-модули
packages/
  contracts/   shared DTO, zod-схемы и API-контракты
db/
  migrations/  SQL-миграции PostgreSQL
deploy/
  caddy/       production Caddyfile
  systemd/     production systemd units для API и workers
scripts/       локальные DB, mobile и deploy workflows
```

## Документация

- [docs/architecture.md](docs/architecture.md) - архитектурные границы проекта
- [docs/release-workflow.md](docs/release-workflow.md) - цикл разработки и
  релиза
- [docs/disaster-recovery.md](docs/disaster-recovery.md) - production backup,
  offsite retention, restore drill и аварийный runbook
- [docs/user-backups.md](docs/user-backups.md) - пользовательский export,
  preview и same-scope merge restore
- [docs/release-notes.md](docs/release-notes.md) - пользовательские заметки к
  релизам
- [docs/mcp-haotika-chatgpt.md](docs/mcp-haotika-chatgpt.md) - подключение
  Haotika MCP Connector в ChatGPT Developer Mode

## API Runtime

API строится как modular monolith поверх Fastify. Основные route-группы:

- public: `/api/health`, `/api/metrics`, `/api/openapi.json`, `/api/docs`,
  `/api/v1/icon-assets/:fileName`, `/api/v1/alice/webhook`
- session: `/api/v1/session`
- planner: `/api/v1/tasks`, `/api/v1/tasks/page`, `/api/v1/task-events`
- сферы: `/api/v1/life-spheres`, `/api/v1/life-spheres/weekly-stats`
- templates: `/api/v1/task-templates`
- capture: `/api/v1/chaos-inbox`
- daily planning: `/api/v1/daily-plan`
- emoji/icon library: `/api/v1/emoji-sets`
- profile assets: `/api/v1/profile-assets/:fileName`
- push notifications: `/api/v1/push/devices`, `/api/v1/push/test`
- backups: `/api/v1/backups/export`, `/api/v1/backups/import/preview`,
  `/api/v1/backups/import/restore`

### API для интеграций

Персональные ключи создаются в **Ещё → Настройки → API и интеграции**.
Они дают выбранный доступ к задачам и покупкам одного пространства через
`/api/public/v1`. [Документация и примеры](docs/public-api.md),
интерактивная спецификация — `/api/docs/#/integrations`.

### Alice skill webhook

Навык Алисы подключается к backend URL:
`https://chaotika.ru/api/v1/alice/webhook`.

Webhook поддерживает команды создания задач:

- `добавь задачу позвонить завтра`
- `добавь задачу купить молоко завтра`
- `добавь задачу купить молоко завтра в 9 часов`
- `надо купить молоко`
- `нужно купить хлеб`
- `добавь в список покупок сыр`
- `запиши сыр в покупки`
- `прочитай задачи на сегодня`
- `какие задачи на завтра`
- `помощь`, `что ты умеешь`, `выход`

Команды `надо купить ...` и явные команды списка покупок пишутся в
`/api/v1/chaos-inbox` с `kind: "shopping"` и `source: "voice"`. Команды
`добавь задачу ...` пишутся в `/api/v1/tasks`.

Для записи в личное рабочее пространство webhook проверяет Chaotika JWT из
заголовка `Authorization: Bearer <token>` или из
`session.user.access_token`, который Яндекс Диалоги передают после связки
аккаунта. Если токена нет, а поверхность поддерживает account linking, webhook
возвращает top-level `start_account_linking` без поля `response`, как требует
авторизация навыков Алисы.

Вход через Google на сайте и Android: [подключение и проверка](docs/google-sign-in.md).

OAuth 2.0 связка аккаунтов для Яндекс Диалогов:

- authorization URL: `https://chaotika.ru/api/v1/oauth/alice/authorize`
- token URL: `https://chaotika.ru/api/v1/oauth/alice/token`
- redirect URI: `https://social.yandex.net/broker/redirect`
- credentials: `ALICE_OAUTH_CLIENT_ID` и `ALICE_OAUTH_CLIENT_SECRET`

`authorize` показывает backend-форму входа в Chaotika, выдает одноразовый
authorization code и редиректит обратно в Яндекс. `token` обменивает code или
refresh token на Chaotika-compatible JWT, который затем приходит в webhook как
`session.user.access_token`.

Команды Алисы разбираются гибридным парсером: явные сценарии покрывают быстрые
правила, а неочевидные фразы могут уходить в LLM fallback, если настроены
provider-neutral LLM параметры. По умолчанию fallback рассчитан на YandexGPT
Lite через OpenAI-compatible Chat Completions: `ALICE_LLM_PROVIDER=yandex`,
`ALICE_LLM_API_KEY` или `YANDEX_API_KEY`, и `ALICE_LLM_YANDEX_FOLDER_ID`
либо явный `ALICE_LLM_MODEL=gpt://<folder_ID>/yandexgpt-5-lite`. LLM возвращает
только структурированный intent, исполнение остается в backend-сервисах
Chaotika.

LLM fallback Алисы сохраняется. Встроенный голосовой ввод web/Android удалён.

`/api/v1/life-spheres` - текущий основной API для сфер жизни. Таблица
`app.projects` остается compatibility-хранилищем для старых task-полей
`project`/`projectId`, но публичный HTTP API для создания и списка сфер идет
через life-spheres routes.

Важные настройки API:

- `DATABASE_URL` по умолчанию:
  `postgres://planner:planner@127.0.0.1:54329/planner_development`
- `API_STORAGE_DRIVER=postgres` - единственный application runtime; `memory`
  разрешен только в тестах
- `API_AUTH_MODE=disabled` - локальный legacy flow через
  `x-workspace-id`/`x-actor-user-id`; разрешен только в `development` и `test`
- `API_AUTH_MODE=jwt` - Chaotika Auth через email/password и собственные JWT
- production runtime требует `API_AUTH_MODE=jwt`, явный `API_CORS_ORIGIN`,
  неплейсхолдерный `AUTH_JWT_SECRET` и включенный RLS mode; с
  `API_DB_RLS_MODE=disabled` API не стартует
- `DATABASE_URL` в production должен быть runtime connection string для
  non-owner DB role. `MIGRATE_DATABASE_URL` используется deploy-скриптом для
  backup/migrations/smoke cleanup под owner/admin role.
- `USER_BACKUP_RESTORE_DATABASE_URL` задает отдельное привилегированное
  подключение для локального `planner-user-backup-restore`; API не получает
  этот credential и вызывает helper по loopback через HMAC. URL не должен
  совпадать с runtime `DATABASE_URL`
- `API_DB_RLS_MODE` переопределяет RLS strategy:
  `disabled`, `claims_only`, `enabled`, `transaction_local`,
  `session_connection`. `transaction_local` требует, чтобы runtime DB user мог
  `SET ROLE authenticated`; `claims_only` сохраняет JWT claims в DB context без
  переключения Postgres role
- `API_TRUST_PROXY_ADDRESSES=127.0.0.1,::1` доверяет forwarded headers только
  от указанных IP/CIDR (список через запятую). Без настройки прокси не доверяются.
  Legacy `API_TRUST_PROXY_HOPS=1` / `true` совместимы только с loopback Caddy;
  для нескольких прокси нужно явно указать их адреса. Новая настройка имеет приоритет.
- `API_TASK_REMINDERS_RUNTIME` управляет напоминаниями задач и заботы:
  `api` запускает poller внутри API процесса, `worker` запускает отдельный
  production systemd service `planner-task-reminders`, `disabled` полностью
  выключает poller. Для strict `transaction_local` используйте `worker` или
  `disabled`; worker должен получать `TASK_REMINDERS_DATABASE_URL` или
  `WORKER_DATABASE_URL`, потому что он выполняет maintenance-запросы без JWT
  subject.
- по умолчанию backend передает DB RLS context через transaction-local settings;
  перед включением этого режима на production надо прогнать
  `npm run db:security:check` с production `DATABASE_URL` и `API_DB_RLS_MODE`
- `DB_SECURITY_REQUIRE_NON_OWNER=1` делает `db:security:check` строгим:
  runtime DB user не должен быть владельцем protected tables и должен проходить
  rollback-only проверку auth/session bootstrap без table-owner bypass
- `npm run db:runtime-role:setup` создает/обновляет non-owner runtime role:
  передайте `MIGRATE_DATABASE_URL`, `DB_RUNTIME_ROLE` и `DB_RUNTIME_PASSWORD`,
  затем настройте `DATABASE_URL` на созданную роль.
- `npm run smoke:api:prod` поднимает API локально с `NODE_ENV=production`,
  `API_AUTH_MODE=jwt`, `API_DB_RLS_MODE=transaction_local` и проверяет реальные
  `health`, `auth`, `session` и `tasks` запросы; перед запуском используйте
  `npm run db:setup`
- `API_ICON_ASSET_DIR` задает локальное хранилище загруженных иконок
- каждый ответ получает `x-request-id`; `/api/metrics` отдает lightweight
  runtime counters в Prometheus-compatible text format
- Android push через FCM включается, если API runtime видит либо
  `FIREBASE_SERVICE_ACCOUNT_PATH`, либо trio
  `FIREBASE_PROJECT_ID`/`FIREBASE_CLIENT_EMAIL`/`FIREBASE_PRIVATE_KEY`

Для production Timeweb PostgreSQL используйте `sslmode=require` и храните
отдельные URLs: runtime non-owner в `DATABASE_URL`, owner/admin в
`MIGRATE_DATABASE_URL`.

## Web Runtime

Web-клиент работает через backend HTTP API и не пишет напрямую в Postgres.

- server state хранится в TanStack Query
- session резолвится через `GET /api/v1/session`
- Chaotika Auth включается через `VITE_AUTH_PROVIDER=planner`
- `VITE_API_ACCESS_TOKEN` можно использовать для локальной разработки против
  authenticated backend runtime
- `VITE_ACTOR_USER_ID` + `VITE_WORKSPACE_ID` принудительно задают legacy
  actor/workspace pair; если обе переменные пустые, session берется из API
- последние snapshots задач, сфер и templates, а также очередь
  write-операций хранятся в IndexedDB через Dexie
- offline queue replay-ится через HTTP API; конфликты версий
  `task_version_conflict` и `life_sphere_version_conflict` остаются в
  конфликтном состоянии
- cursor sync читает `/api/v1/task-events`, хранит последний event id локально и
  инвалидирует query cache при новых событиях; polling включен по умолчанию

Текущие экраны: `/today`, `/calendar`, `/shopping`, `/cleaning`,
`/cleaning/settings`, `/spheres`, `/spheres/:sphereId`, `/habits`, `/more`,
`/profile`, `/admin`. Старый `/timeline` оставлен как redirect на `/calendar`
с дневным режимом.

## Mobile Runtime

Проект поддерживает два мобильных канала: installable `PWA` и нативную оболочку
через Capacitor.

Пошаговый end-to-end workflow от локальной разработки до production rollout
описан в [docs/release-workflow.md](docs/release-workflow.md).

- `PWA` использует `apps/web/public/manifest.webmanifest` и
  `apps/web/public/sw.js`
- service worker регистрируется только в production browser build и не
  включается внутри Capacitor webview
- Capacitor config лежит в `capacitor.config.ts`, а нативные проекты живут в
  `ios/` и `android/`
- исходник для нативных иконок и splash лежит в `assets/logo.png`; для
  регенерации используйте `npm run mobile:assets`
- для one-command подготовки native release используйте
  `npm run mobile:release -- --api-url=https://chaotika.ru --version=1.0.1 --build=2`
- [публикация в RuStore](docs/rustore-release.md) использует отдельный
  универсальный APK, тот же ключ подписи Android и отдельный ключ API.
  Укажите `rustore` в запросе на релиз и подтвердите отправку после dry-run.
- для one-command сборки release-артефактов используйте, например,
  `npm run mobile:release -- --api-url=https://chaotika.ru --version=1.0.1 --build=2 --build-artifacts=all --android-format=both`
- для обновления нативных оболочек после изменений web используйте
  `npm run mobile:sync`
- для dev/staging/prod mobile-сборок `VITE_API_BASE_URL` должен указывать на
  API, доступный с устройства; `http://127.0.0.1:3001` работает только в
  браузере на той же машине, для Android emulator нужен `http://10.0.2.2:3001`,
  а для физического устройства обычно нужен публичный `https` URL
- production API CORS должен разрешать origin нативной оболочки Capacitor:
  минимум `https://localhost` для Android и `capacitor://localhost` для iOS
- для Android push нужно добавить Firebase Android app config в
  `android/app/google-services.json`, затем выполнить `npm run mobile:sync:android`;
  release-сборка APK/AAB без корректного конфига для `ru.chaotika.app`
  намеренно завершается ошибкой
- Android-клиент сам регистрирует FCM token после входа в приложение и может
  принимать тестовый push через `POST /api/v1/push/test`

## Интеграция с Алисой

Алиса продолжает создавать задачи и покупки после привязки аккаунта.
Встроенная запись с микрофона, фоновое прослушивание и wake word удалены.
Системная диктовка клавиатуры продолжает работать. План перехода и проверки:
[docs/voice-removal/report.md](docs/voice-removal/report.md).

## Production Data Platform

Production-данные приложения живут в Timeweb Managed PostgreSQL, а backend
остается единственной точкой чтения и записи для UI.

- `db/migrations` - источник истины для SQL-схемы
- `npm run db:migrations:check` проверяет формат имен, монотонность sequence и
  новые дубли номеров миграций; исторический applied-дубль зафиксирован в
  allowlist, чтобы не переименовывать уже примененный SQL-файл
- runner миграций хранит checksum и количество statements, берет advisory lock и
  падает при изменении уже примененной migration
- production deploy перед миграциями делает проверенный `pg_dump` backup с
  checksum sidecar и ограниченной ротацией
- infrastructure backup включает PostgreSQL и `API_ICON_ASSET_DIR`, отправляет
  зашифрованную копию в Restic и ежемесячно проверяется изолированным restore
  drill; runbook находится в
  [docs/disaster-recovery.md](docs/disaster-recovery.md)
- `npm run db:security:check` проверяет, что protected tables остаются под RLS
- Auth полностью обслуживается backend: email/password, JWT, refresh tokens и
  password reset
- основной sync идет через polling `/api/v1/task-events` и backend API
- Storage подготовлен приватным bucket `task-attachments`; UI не пишет туда
  напрямую
- PGMQ/pg_cron hooks активируются условно при наличии расширений в PostgreSQL
- иконки emoji library сейчас хранятся локально через API в
  `API_ICON_ASSET_DIR`, а не во внешнем storage

## Production Deploy

Текущий production target описан в [DEPLOY_RU.md](DEPLOY_RU.md):

- домен `chaotika.ru`
- VPS `147.45.158.186`
- Caddy как HTTPS reverse proxy
- systemd service `planner-api`
- systemd service `planner-user-backup-restore` для строго ограниченного
  same-scope restore
- systemd service `planner-task-reminders`, если
  `API_TASK_REMINDERS_RUNTIME=worker`
- root-only source env в `/etc/planner/planner.env`; deploy генерирует узкие
  `api.env`, `restore-helper.env`, `reminders.env` и backup env-файлы
- API, restore helper, reminders, backup и alert работают под разными Unix
  users; active release принадлежит root и недоступен им для записи
- web build обслуживается из `/opt/planner/current/apps/web/dist`
- загруженные иконки лежат в `/var/lib/planner/icon-assets`

После первичной подготовки сервера обновление выполняется командой:

```bash
npm run deploy:prod
```

Локальный deploy остается штатным workflow, но скрипт деплоит только код,
который уже есть в Git:

- рабочее дерево должно быть чистым
- текущая ветка должна иметь upstream
- текущий commit должен быть запушен и совпадать с upstream
- текущий commit должен уже входить в `origin/main`, то есть PR влит

Если проверка не проходит, сначала выполните `git commit`, `git push` или
`git pull --ff-only`, либо влейте PR и деплойте из `main`, затем повторите
`npm run deploy:prod`. Аварийный обход для не влитого коммита —
`--allow-non-main`.

После успешного deploy скрипт ставит на выкаченный commit тег
`deploy/YYYYMMDD-HHMMSS` (UTC) и пушит его. Что сейчас в production:

```bash
git fetch --tags && git tag --list 'deploy/*' --sort=-creatordate | head -1
```

## Документация

- [docs/shared-workspace.md](docs/shared-workspace.md) - модель `Shared
Workspace`: роли, права, жизненный цикл и правила обновления документации
- [docs/architecture.md](docs/architecture.md) - слои web-клиента и стратегия
  состояния
- [docs/release-workflow.md](docs/release-workflow.md) - пошаговый workflow от
  разработки до production web/PWA/store release
- [docs/codex-release-instruction.md](docs/codex-release-instruction.md) -
  готовая инструкция для Codex: commit, push, deploy, APK и Telegram-отчет
- [.claude/skills/release/SKILL.md](.claude/skills/release/SKILL.md) - тот же
  релиз для Claude Code, запускается командой `/release`
- [docs/adr/0001-platform-foundation.md](docs/adr/0001-platform-foundation.md)
  - базовое архитектурное решение по платформе
- [DEPLOY_RU.md](DEPLOY_RU.md) - production deployment на текущий VPS

## Контроль качества

- pre-commit hook запускает `lint-staged`
- CI запускает `npm run ci`
- `npm run check` начинается с `npm run toolchain:check` и
  `npm run db:migrations:check`, чтобы Node/npm и SQL-миграции не расходились
  до запуска тяжелых проверок
- основной CI job поднимает PostgreSQL 19, применяет миграции, запускает
  `npm run db:security:check`, `npm run test:api:postgres`,
  `npm run smoke:api:prod` и `npm run test:e2e`
- отдельный CI job `postgres-17-compat` применяет те же миграции и проверяет
  security invariants, PostgreSQL contract tests и production API smoke на
  production-compatible PostgreSQL 17
- Renovate сохраняет ветку 17.x для образа в `postgres-17-compat`. PostgreSQL
  19 в основном CI и локальном Docker Compose обновляется независимо
- `eslint` и `@eslint/js` обновляются одной группой Renovate; major/minor
  требуют approval в Dependency Dashboard. ESLint 10 пока блокируется
  peer dependency `eslint-plugin-jsx-a11y@6.10.2`, которая допускает ESLint
  только до 9.x. Переход требует совместимого релиза плагина доступности
- отдельный CI job `android` запускает `npm run mobile:android:ci`, включая
  Capacitor sync, Gradle unit-тесты и debug assemble smoke
- локальный pre-release gate: `npm run release:check` запускает `npm run ci` и
  затем тот же Android gate
- shared contracts валидируются через `zod`
- web unit-тесты запускаются через Vitest
- web coverage имеет общие thresholds в `apps/web/vite.config.ts` и hotspot
  guard в `scripts/check-web-coverage-hotspots.mjs`
- `npm run build:budget` запрещает preload тяжелых lazy chunks и контролирует
  размер initial JS после production build
- API coverage запускается через встроенный Node test runner
- API тесты запускаются через встроенный Node test runner с `tsx`
- `npm run audit:prod` и `npm run audit:dev-tooling` должны оставаться чистыми;
  tooling для native assets запускается из isolated `npx`, чтобы не держать
  уязвимые transient dev-dependencies в lockfile
- `glob` закреплен на `14.0.3`, а современный `minimatch` у TypeScript ESLint —
  на `11.0.4` для исправления GHSA-3g3m-2fjr-6pw4 и GHSA-g3hv-75wg-m249.
  Для четырех dev-only копий `minimatch 3.1.5` действует узкое исключение
  GHSA-g3hv-75wg-m249 до 2 декабря 2026: эта версия не содержит описанный в
  advisory оптимизатор `firstPhasePreProcess`/`optimizationLevel`, а ее
  потребители используют несовместимый с v11 CommonJS API. Проверка сверяет
  версии и dev-only пути с lockfile, не допускает другие advisory или повышение
  severity. До истечения срока нужно повторно проверить upstream-исправления
  ESLint и `eslint-plugin-jsx-a11y`. В production audit исключений нет.
