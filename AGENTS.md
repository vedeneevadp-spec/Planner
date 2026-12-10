# AGENTS.md

Chaotika (Planner) — планировщик: web + PWA + Capacitor-приложения
iOS/Android поверх одного React-бандла, Fastify API, PostgreSQL с RLS.
Production: `https://chaotika.ru`.

## Язык и стиль

- Отвечать, писать сводки, release notes и тексты интерфейса по-русски.
- Коммиты: `type(scope): описание по-русски`, например
  `feat(today): карточка с фразой дня`. Типы: feat, fix, chore, docs, test,
  refactor.
- Ветки: `feat/<кратко>`, `fix/<кратко>`, `chore/<кратко>`. PR сливаются в
  `main` через squash-merge.
- Коммитить, пушить, деплоить и что-либо отправлять — только по явной просьбе.

## Где что лежит

- `apps/web` — React-клиент, feature-oriented структура (app → pages → widgets →
  features → entities → shared). Правила слоёв:
  [docs/architecture.md](docs/architecture.md).
- `apps/api` — Fastify API, модули в `apps/api/src/modules/<домен>`. У
  репозиториев две реализации: `*.repository.memory.ts` и
  `*.repository.postgres.ts`. Меняя одну, меняй и вторую.
- `packages/contracts` — общие zod-контракты web ↔ API.
- `db/migrations` — SQL-миграции, применяются по порядку имени файла.
- `android/`, `ios/` — нативные оболочки Capacitor и плагины.
- `scripts/` — деплой, релизы, бэкапы, проверки (`*.mjs`).
- `docs/` — runbook'и и ADR. `docs/archive/` — описания удалённых функций, не
  инструкции.

## Окружение

- Node и npm закреплены (`.nvmrc`, `packageManager`). В обычной оболочке
  `node` может оказаться другой версии: `.npmrc` переключает версию только
  внутри `npm run`. Поэтому запускай всё через `npm run <script>` или
  `npm exec`, а не через голые `node`, `npx`, `tsx`.
- Локальный запуск web + API + Postgres: `npm run dev:local` (нужен Docker,
  порты 5173 и 3001; авторизация отключена, есть сид-пользователь). Для превью
  используй конфигурацию `planner-local` из `.claude/launch.json`.
- Только web против уже запущенного API: `npm run dev`.

## Проверки

Быстрые — запускать после любых изменений кода:

| Команда                | Время | Что проверяет                                       |
| ---------------------- | ----- | --------------------------------------------------- |
| `npm run typecheck`    | ~15 с | web, contracts, api                                 |
| `npm run lint`         | ~40 с | eslint + `time:guard` (запрет прямой работы с Date) |
| `npm run test:web:run` | ~20 с | vitest для web; можно передать путь к файлу         |
| `npm run test:api`     | ~6 с  | node:test для API на memory-хранилище               |

По типу изменения дополнительно:

- SQL, RLS, postgres-репозитории → `npm run db:migrations:check` и
  `npm run test:api:postgres` (нужен `npm run db:up`).
- Контракты или маршруты API → `npm run openapi:check`.
- Auth, сессии, восстановление на мобильных, offline-очередь, виджет →
  `npm run test:mobile-auth`.
- Роутинг и основной сценарий планировщика → `npm run test:e2e`.
- Удалённые экспорты и файлы → `npm run deadcode:strict`.
- Форматирование при коммите делает `lint-staged`; вручную —
  `npm run format:check`.

`npm run ci` — полный гейт (около 10 минут). Его запускает GitHub CI на каждый
PR; локально — перед релизом или по просьбе.

## Инварианты — не нарушать

- **Время.** В логике планировщика не использовать `Date` напрямую: только
  `TimeService` из `apps/web/src/shared/time` и `packages/contracts/src/time`.
  Даты без времени — строки `YYYY-MM-DD`, не UTC-полночь. Подробнее:
  [docs/time-system.md](docs/time-system.md). Нарушения ловит
  `npm run time:guard`.
- **Миграции.** Уже существующие файлы в `db/migrations` не редактировать —
  только новая миграция. Миграции должны быть обратно совместимы с предыдущим
  релизом: автооткат деплоя возвращает код, но не схему.
- **Авторизация на мобильных.** Нельзя разлогинивать пользователя без явного
  выхода или подтверждённой серверной ревокации сессии устройства:
  [ADR 0002](docs/adr/0002-auth-session-stability.md).
- **Офлайн.** Изменения из offline-очередей (`offline-*-store.ts`) не должны
  теряться и не должны перезаписывать более новые данные.
- **Два хранилища API.** Поведение memory- и postgres-репозиториев одинаково.
  Где есть `*.repository.contract.ts`, он прогоняется на обеих реализациях:
  новые сценарии добавляй туда.
- **Версия приложения.** Единственный источник — `version` в корневом
  `package.json`. Менять только `npm run version:set -- --version=X.Y.Z
--build=N`, не правя вручную `build.gradle` и `project.pbxproj`.
  `npm run version:check` (входит в CI) сверяет `package.json`, lock, Android,
  iOS и последний раздел `## vX.Y.Z` в release notes.

## Без явной просьбы не делать

- `npm run deploy:prod`, `mobile:update:publish`, подписанные
  `mobile:release*`, `ssh` на production, команды `db:*` против production.
- `gh pr merge` и `git push`.
- Читать или выводить содержимое `.env*` (кроме `*.example`), keystore и
  `android/keystore.properties`.
- Отправлять сообщения в Telegram (`npm run notify:telegram` без `--dry-run`)
  или куда-либо ещё.
- Создавать git worktree внутри репозитория (в `tmp/`) — только в каталоге вне
  проекта.

## Релизы

Полный релиз запускается командой `/release`
([.claude/skills/release/SKILL.md](.claude/skills/release/SKILL.md)): версия,
release notes, проверки, PR, merge, деплой, APK и отчёт в Telegram. Порядок
релиза и выбор проверок по типу изменений —
[docs/release-workflow.md](docs/release-workflow.md). Пользовательские заметки
к релизу — [docs/release-notes.md](docs/release-notes.md), раздел `Unreleased`.
Первичная настройка сервера — [DEPLOY_RU.md](DEPLOY_RU.md).

- `npm run deploy:prod` выкатывает только commit, уже влитый в `origin/main`;
  вместо локального `npm run ci` он берёт результат GitHub CI для этого commit
  и после успеха ставит тег `deploy/YYYYMMDD-HHMMSS`. Флаги `--allow-non-main`
  и `--skip-checks` — только по явной просьбе.
- Отчёты в Telegram — `npm run notify:telegram -- --to=personal|group ...`;
  токены скрипт читает сам, их не нужно читать или выводить.

## Работа по макетам Figma

- Если Figma MCP подключён: получить контекст и скриншот нужного фрейма до
  написания кода; при большом ответе запрашивать только нужные узлы.
- Сначала переиспользовать существующие компоненты, токены и стили проекта; не
  заводить параллельную дизайн-систему.
- Повторять отступы, иерархию, типографику, цвета, состояния и адаптивность.
- Иконки и картинки брать из макета или существующих ассетов, не подключать
  новые icon-пакеты.

## Общие правила

- Изменения ограничивать запрошенным экраном или функцией.
- Новые production-зависимости — только с объяснением, зачем они нужны.
- Семантичный доступный HTML; TypeScript без обходов типов.
- После UI-изменений открыть маршрут в dev-сервере и проверить глазами.
- В конце перечислить изменённые файлы, запущенные проверки и компромиссы.

## Agent skills

Навыки Matt Pocock запускай по моей просьбе. Если шаг навыка противоречит
правилам выше, пропусти его и сообщи об этом. Сохраняй все проверки проекта.
Вызов навыка не разрешает коммит, push, публикации, отправку сообщений,
операции с production, чтение секретов или запуск релиза. Порядок релиза
и все его подтверждения остаются в силе. Для Codex есть
[инструкция по выпуску](docs/codex-release-instruction.md).

Без отдельной просьбы работай без субагентов. Если инструмента Skill нет,
читай инструкции названных зависимостей из `.agents/skills/<имя>/SKILL.md`.

### Issue tracker

Для задач навыков используй [локальные файлы](docs/agents/issue-tracker.md).
Ревью до коммита делай по `git diff HEAD -- <пути задачи>`. Новые файлы
задачи найди через `git status --short --untracked-files=all -- <пути задачи>`
и прочитай отдельно. Сначала проверь правила проекта, затем критерии задачи.
Выводы представь раздельно.

### Domain docs

У web, API и contracts [общие термины и решения](docs/agents/domain.md).
