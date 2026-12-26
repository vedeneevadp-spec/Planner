# Цикл разработки и релиза

Документ описывает текущий рабочий путь проекта от локальной разработки до
доставки изменений пользователю через:

- web production на `https://chaotika.ru`
- installable `PWA`
- нативные iOS/Android приложения через Capacitor

Для первичной настройки production VPS используйте
[DEPLOY_RU.md](../DEPLOY_RU.md). Этот документ фокусируется на повторяемом
workflow релиза.

Migration runner поддерживает только транзакционный режим с advisory lock на
всё применение схемы. `DB_MIGRATE_MODE=stateless` теперь отклоняется до подключения
к БД: повтор отдельных DDL после reconnect не обеспечивает атомарность прав и
миграций. Используйте прямой или session-persistent `MIGRATE_DATABASE_URL`;
pooler без закрепления соединения не подходит для миграций.

Удаление встроенного голосового ввода имеет отдельный
[план выпуска и отката](voice-removal/release-plan.md): старый backend
несовместим с удалением столбцов в миграции 000106. Обычный автоматический
откат на старую версию после этой миграции не подходит.

## Каналы доставки

| Канал             | Как пользователь получает обновление                                                         |
| ----------------- | -------------------------------------------------------------------------------------------- |
| Web               | сразу после `npm run deploy:prod` и обновления страницы                                      |
| PWA               | через production web deploy; service worker обновляется при следующем заходе                 |
| iOS / Android app | после новой сборки и публикации в выбранном канале (App Store, Google Play, RuStore или APK) |

Критичный вывод: production deploy обновляет web и PWA, но не обновляет уже
установленные store-приложения. В Capacitor сейчас нет live update-механизма,
поэтому UI-изменения для iOS/Android требуют новой публикации в store.

Для auth/session изменений действует отдельный критичный инвариант:
авторизованного мобильного пользователя нельзя разлогинивать без явного нажатия
на выход или подтвержденной серверной ревокации текущей device session. Правила
и gate описаны в [ADR 0002](./adr/0002-auth-session-stability.md). Для ручного
проверочного прохода на установленном приложении используйте:

```bash
npm run mobile:auth-smoke -- --api-url=https://chaotika.ru --android
```

## Когда какой релиз нужен

| Тип изменения                     | Нужен production deploy | Нужен store release | Дополнительно                              |
| --------------------------------- | ----------------------- | ------------------- | ------------------------------------------ |
| Backend-only, без breaking change | да                      | нет                 | проверить API smoke                        |
| Web UI / UX / маршруты            | да                      | да                  | `mobile:sync` перед native build           |
| PWA manifest / service worker     | да                      | нет                 | проверить install/update flow              |
| Иконки / splash / branding native | нет                     | да                  | `npm run mobile:assets`                    |
| SQL schema / backend contract     | да                      | иногда              | применить migrations до/во время релиза    |
| Capacitor plugin / permissions    | возможно                | да                  | проверить Xcode / Android Studio настройки |

Store release не нужен только тогда, когда установленное нативное приложение
продолжает корректно работать с новым backend без изменений встроенного web
bundle и native shell.

## 1. Поднять локальную среду

Локальный Postgres runtime:

```bash
npm ci
npm run db:setup
npm run dev:api
npm run dev
```

Что проверить:

1. web открывается локально через Vite
2. API отвечает на `/api/health`, а `/api/ready` подтверждает готовность зависимостей
3. авторизация и основные сценарии работают на нужном runtime

Если задача затрагивает только UI и browser runtime, этого шага обычно
достаточно для основной разработки.

## 2. Разрабатывать и проверять feature в web

Базовый рабочий цикл:

1. писать код и проверять сценарий в `npm run dev`
2. если меняется API или схема, обновить backend и миграции
3. если меняется brand asset для native app, заменить `assets/logo.png`
4. перед фиксацией прогнать локальные проверки

Минимальный набор проверок:

```bash
npm run lint
npm run test:web:run
npm run build
```

Полный локальный гейт:

```bash
npm run check
```

Если релиз затрагивает backend schema, `npm run deploy:prod` сам снимает backup,
запускает migration runner и проверяет RLS/security-инварианты. Ручной запуск
нужен только для отдельного staging/prod maintenance окна:

```bash
MIGRATE_DATABASE_URL="postgres://owner-or-admin..." npm run db:backup
MIGRATE_DATABASE_URL="postgres://owner-or-admin..." npm run db:migrate
DATABASE_URL="postgres://runtime-non-owner..." API_DB_RLS_MODE=transaction_local DB_SECURITY_REQUIRE_NON_OWNER=1 npm run db:security:check
```

Для текущего production окружения ручные DB-команды обычно безопаснее делать на
VPS, чтобы использовать тот же сетевой контур и `/etc/planner/planner.env`:

```bash
ssh root@147.45.158.186
cd /opt/planner/current
npm run prod:env -- npm run db:backup
npm run prod:env -- npm run db:migrate
DB_SECURITY_REQUIRE_NON_OWNER=1 npm run prod:env -- npm run db:security:check
```

Не делайте `. /etc/planner/planner.env`: production env может содержать
значения, которые валидны для systemd EnvironmentFile, но не являются
безопасным shell input. `npm run prod:env` читает env-файл parser-based и не
печатает секреты.

В strict RLS production `DATABASE_URL` - это runtime non-owner role, а
`MIGRATE_DATABASE_URL` - owner/admin role для миграций. Если включен
`API_TASK_REMINDERS_RUNTIME=worker`, worker должен иметь
`TASK_REMINDERS_DATABASE_URL` или `WORKER_DATABASE_URL`, потому что он выполняет
maintenance-запросы без JWT subject.

Same-scope пользовательский restore использует отдельный
`USER_BACKUP_RESTORE_DATABASE_URL`. Deploy требует этот URL и запрещает
совпадение с runtime `DATABASE_URL`, но передает credential только отдельному
`planner-user-backup-restore`. API получает loopback URL и HMAC secret, а не
привилегированный DB URL.

`/etc/planner/planner.env` служит только root-only источником конфигурации.
Deploy атомарно создает минимальные env-файлы для API, reminder worker, restore
helper, backup и alert jobs. Active release после сборки и `npm prune
--omit=dev` становится root-owned/read-only; runtime запускает собранный JS без
`tsx`, TypeScript и Vite.

Migration runner хранит checksum примененных файлов и берет PostgreSQL advisory
lock; уже примененные SQL-файлы нужно менять новой migration, а не правкой
старой.

## 3. Проверить production browser build и PWA локально

Service worker регистрируется только в production browser build, поэтому PWA не
проверяется через обычный `npm run dev`.

Локальная проверка:

```bash
npm run build
npm run preview
```

Что проверить:

1. приложение открывается через preview build
2. `manifest.webmanifest` доступен
3. install prompt / Add to Home Screen работает в поддерживаемом браузере
4. после повторного открытия PWA подхватывает production bundle и service worker

Если релиз меняет только PWA/runtime browser behavior, до этого шага можно не
открывать native IDE.

## 4. Проверить мобильную оболочку через Capacitor

Для нативной проверки нужен API, доступный эмулятору или устройству. Значение
`http://127.0.0.1:3001` годится только для браузера на той же машине.

Практические варианты:

- Android emulator: `VITE_API_BASE_URL=http://10.0.2.2:3001`
- физическое устройство: публичный `https` URL backend
- staging/prod mobile smoke: staging/prod `https` URL

Если менялись иконки или splash:

```bash
npm run mobile:assets
```

Синхронизация web bundle в native проекты:

```bash
VITE_API_BASE_URL=https://chaotika.ru npm run mobile:sync
```

Открыть проекты в IDE:

```bash
npm run mobile:open:ios
npm run mobile:open:android
```

Что проверить на симуляторе или устройстве:

1. запуск приложения
2. логин и session bootstrap
3. навигация и safe-area
4. работа с offline snapshots и очередью
5. сетевые сценарии на реальном backend URL
6. для auth/session изменений: повторное открытие уже авторизованного
   приложения без access-check flash при наличии cached session
7. для auth/session изменений: background/resume, краткий offline/online и
   отсутствие silent logout без нажатия на кнопку выхода
8. для widget/offline изменений: завершение задачи из Android widget не должно
   создавать конфликт в "Еще" после открытия приложения

Во время mobile auth smoke смотрите structured события в native console:
`[chaotika:event]`, либо в WebView через
`window.__CHAOTIKA_DIAGNOSTICS__.events`. Критичные имена событий:
`auth_refresh_deferred`, `auth_device_session_kept`, `auth_session_cleared`,
`offline_mutation_conflicted`, `widget_completion_replayed`,
`widget_completion_queued`, `widget_completion_acknowledged`.

## 5. Подготовить release candidate

Перед релизом собрать минимальный чек-лист:

1. `npm run ci`
2. `npm run test:mobile-auth`, если менялись auth/session/mobile restore
3. `npm run mobile:auth-smoke -- --api-url=<staging-or-prod-url> --android`,
   если менялись auth/session/mobile restore/widget/offline completion
4. `npm run test:api:postgres`, если менялись SQL/RLS/backend data access
5. `npm run test:e2e`, если менялись auth, routing или основной planner flow
6. `npm run mobile:doctor`, если планируется store release
7. production env готов для backend и web runtime
8. иконки и splash пересобраны, если менялся брендинг
9. release notes обновлены в [docs/release-notes.md](./release-notes.md)

Release notes ведутся как пользовательский документ:

- до релиза новые пункты собираются в `Unreleased`
- перед rollout раздел переносится в `vX.Y.Z - YYYY-MM-DD`
- в разделе указываются каналы: `Web`, `PWA`, `iOS`, `Android`
- текст должен описывать пользовательский эффект, а не внутреннюю реализацию
- store release notes копируются из того же раздела с учетом лимитов площадки

Версия приложения хранится в одном месте — `version` корневого
`package.json`. Меняйте её только командой
`npm run version:set -- --version=X.Y.Z --build=N` (или `mobile:release
--version/--build`): она синхронно обновляет `package-lock.json`, Android и
iOS. `npm run version:check` (входит в `npm run check` и CI) требует, чтобы
версия совпадала везде, включая последний раздел `## vX.Y.Z` в release notes.
Эту же версию API записывает в резервные копии.

Если релиз включает store build, обновить версии native приложений.

Android:

- файл: `android/app/build.gradle`
- увеличить `versionCode`
- обновить `versionName`

iOS:

- проект: `ios/App/App.xcodeproj`
- увеличить `CURRENT_PROJECT_VERSION`
- обновить `MARKETING_VERSION`

Android и iOS используют одинаковые номера: `versionName` = `MARKETING_VERSION`,
`versionCode` = `CURRENT_PROJECT_VERSION`. Текущие значения смотрите в файлах, а
не в этом документе:

```bash
grep -nE 'versionCode|versionName' android/app/build.gradle
grep -nE 'MARKETING_VERSION|CURRENT_PROJECT_VERSION' ios/App/App.xcodeproj/project.pbxproj | sort -u
```

Версии нужно менять перед каждой публикацией нового build в store. Вручную их
обычно не правят: `npm run mobile:release -- --version=X.Y.Z --build=N`
обновляет оба проекта (см. раздел 7).

## 6. Выкатить web и PWA в production

Первичная настройка production сервера описана в
[DEPLOY_RU.md](../DEPLOY_RU.md). Для обычного повторного релиза основной шаг
один:

```bash
npm run deploy:prod
```

Что делает скрипт:

1. отказывается работать с dirty worktree, незапушенным commit и commit,
   которого нет в `origin/main` (аварийный обход — `--allow-non-main`)
2. берет неблокирующий remote `flock` до проверок и удерживает
   его во время передачи source archive, build, migrations, activation, healthchecks и
   retention; параллельный deploy сразу завершается, не ожидая освобождения lock
   Source archive передается небольшими частями с retry, после чего сервер проверяет
   SHA-256 собранного архива до распаковки. Частичный или поврежденный release не
   будет собран или активирован после обрыва SSH.
3. проверяет GitHub CI (`ci.yml`) для этого commit через `gh`: успешный run
   заменяет локальный `npm run ci`, незавершённый ожидается, упавший
   останавливает deploy; без `gh` или без run запускается `npm run ci`
   локально. `--local-checks` — всегда локально, `--skip-checks` — без проверок
4. синхронизирует проект в неизменяемый каталог
   `/opt/planner/releases/<commit>`, не затрагивая текущий release
5. проверяет на сервере, что Node/npm совпадают с закрепленными версиями проекта
6. валидирует production env на сервере
7. снимает `pg_dump` backup в `/opt/planner/shared/backups`, если не указан
   `--skip-db-backup`; dump проверяется через `pg_restore --list`, получает
   SHA-256 sidecar и участвует в ограниченной ротации
8. запускает `npm run db:migrate` и `npm run db:security:check`
9. собирает production web с `VITE_API_BASE_URL=https://chaotika.ru`
10. атомарно переключает `/opt/planner/current` и перезапускает API
11. запускает `npm run smoke:api:prod` против уже поднятого API на
    `http://127.0.0.1:3001`, чтобы проверить authenticated запросы, а не только
    `/api/health`
12. включает и перезапускает `planner-task-reminders`, если
    `API_TASK_REMINDERS_RUNTIME=worker`; иначе останавливает отдельный worker
13. reload-ит Caddy; при ошибке после переключения возвращает previous symlink,
    unit-файлы и Caddyfile, затем перезапускает сервисы
14. проверяет `http://127.0.0.1:3001/api/ready`
15. проверяет `https://chaotika.ru/api/ready`
16. сохраняет текущий и предыдущий release и удаляет самые старые каталоги
    сверх `DEPLOY_RELEASE_RETENTION` (по умолчанию 5)
17. ставит на выкаченный commit аннотированный тег `deploy/YYYYMMDD-HHMMSS`
    (UTC, в сообщении — версия приложения и ветка) и пушит его; ошибка тега
    не роняет уже успешный deploy, скрипт печатает команду для ручного тега

Перед deploy PR должен быть влит в `main`: `git switch main && git pull
--ff-only && npm run deploy:prod`. Что сейчас в production:
`git fetch --tags && git tag --list 'deploy/*' --sort=-creatordate | head -1`.

Если в production env включены `BACKUP_AUTOMATION_ENABLED=1` и
`RESTORE_DRILL_AUTOMATION_ENABLED=1`, deploy также проверяет
`/etc/planner/backup.env`, persistent asset directory, Restic credentials,
alert webhook и isolated drill DB URL, затем устанавливает и включает backup,
retention и restore-drill timers. Полная первичная настройка и аварийный runbook
описаны в [disaster-recovery.md](./disaster-recovery.md).

Автоматический rollback возвращает код и runtime-конфигурацию, но не откатывает
уже примененные DB migrations. Production migrations должны оставаться
backward-compatible с предыдущим release.

После deploy проверить вручную:

1. `https://chaotika.ru`
2. `https://chaotika.ru/api/ready`
3. логин
4. основные пользовательские экраны
5. PWA install/open flow в production браузере
6. release notes соответствуют фактически выкаченным каналам

## 7. Выпустить iOS и Android build

Для Google Play используйте отдельную команду
`npm run mobile:release:google-play -- --api-url=https://chaotika.ru`.
Она исключает внешний APK-updater из магазинной сборки и проверяет готовый
AAB. Подготовка карточки, анкет и закрытого теста описана в
[инструкции Google Play](./google-play-release.md).

Этот шаг нужен только если изменения должны дойти до пользователей store-app.

Большую часть подготовки можно автоматизировать одной командой:

```bash
npm run mobile:release -- --api-url=https://chaotika.ru --version=1.0.1 --build=2
```

Что делает команда:

1. обновляет `versionName` / `MARKETING_VERSION`
2. обновляет `versionCode` / `CURRENT_PROJECT_VERSION`
3. при необходимости может пересобрать native assets через флаг `--assets`
4. выполняет `mobile:sync` с указанным `VITE_API_BASE_URL`
5. при флаге `--open=ios|android|all` может сразу открыть IDE

Если нужен не только sync, но и сборка release-артефактов:

```bash
npm run mobile:release -- --api-url=https://chaotika.ru --version=1.0.1 --build=2 --build-artifacts=all --android-format=bundle
```

Дополнительно:

- `--build-artifacts=android|ios|all` включает native build после sync
- `--android-format=apk|bundle|both` выбирает формат Android release
- `--ios-export-options=ios/ExportOptions.plist` после archive экспортирует IPA
- `--android-sdk=...` позволяет явно указать SDK, если он не найден
- `--ios-developer-dir=...` позволяет явно указать полный Xcode developer dir

Для [RuStore](./rustore-release.md) после успешного деплоя соберите отдельный
универсальный APK без внешнего установщика. Заранее сохраните копию прямого
arm64 APK для обновлений внутри приложения и Telegram, а также AAB Google Play,
если он собран. Следующая сборка может перезаписать файлы Gradle.

```bash
npm run mobile:release:rustore -- --api-url=https://chaotika.ru
npm run mobile:publish:rustore:dry-run
```

После проверки APK и **явного подтверждения выпуска в RuStore** передайте
значение из dry-run. Магазин опубликует обновление для всех после одобрения.

```bash
npm run mobile:publish:rustore -- --confirm=<значение-из-dry-run>
npm run mobile:publish:rustore:status -- --version-id=<versionId>
```

Для отчёта сохраните versionId и статус. Только `ACTIVE` подтверждает
публикацию. В случае сбоя проверьте состояние версии, прежде чем повторять
операцию. При существующем черновике не создавайте новый.

Перед первым запуском нужно настроить release signing:

1. создать `android/keystore.properties` из `android/keystore.properties.example`
2. положить keystore, например, в `android/keystore/chaotika-upload.jks`
3. заполнить:

```text
storeFile=keystore/chaotika-upload.jks
storePassword=...
keyAlias=...
keyPassword=...
```

Альтернатива: вместо файла передать те же значения через env:

```bash
ANDROID_KEYSTORE_PATH=/absolute/path/to/chaotika-upload.jks
ANDROID_KEYSTORE_PASSWORD=...
ANDROID_KEY_ALIAS=...
ANDROID_KEY_PASSWORD=...
```

После успешной сборки signed APK лежит в:

```text
android/app/build/outputs/apk/release/app-release.apk
```

Для Android APK с поддержкой обновлений внутри приложения после проверки
сборки опубликуйте её через `npm run mobile:update:publish`. Подготовка без
публикации, требования к подписи и порядок первого выпуска описаны в
[инструкции обновления Android](./android-app-updates.md).

После успешной сборки signed AAB лежит в:

```text
android/app/build/outputs/bundle/release/app-release.aab
```

Примеры:

```bash
npm run mobile:release -- --api-url=https://staging.chaotika.ru --build=15
npm run mobile:release -- --api-url=https://chaotika.ru --version=1.0.1 --build=2 --open=ios
npm run mobile:release -- --api-url=https://chaotika.ru --version=1.1.0 --build=7 --assets --open=all
```

Базовый поток:

1. выставить production или staging `VITE_API_BASE_URL`
2. выполнить `npm run mobile:sync`
3. открыть Xcode / Android Studio
4. обновить version/build number
5. собрать release build
6. загрузить его в TestFlight / App Store Connect и Google Play Console
7. пройти smoke-проверку на собранном release build
8. отправить на review / rollout

Загрузка в Google Play Alpha и RuStore выполняется отдельными локальными
командами после подтверждения выбранных каналов. CI ничего не публикует.

Текущая one-command автоматизация покрывает:

- version/build bump
- asset regeneration
- `mobile:sync`
- Android `assembleRelease` / `bundleRelease`
- iOS `xcodebuild archive`
- optional `xcodebuild -exportArchive`, если передан `ExportOptions.plist`

Она не покрывает:

- настройку signing certificates / provisioning profiles
- первый запуск Xcode (`sudo xcodebuild -runFirstLaunch`)
- загрузку в App Store Connect

Это значит, что `npm run deploy:prod` и web rollout можно сделать отдельно от
store release. Если релиз срочный, backend и web можно выкатить сразу, а native
пакеты отправить позже, если они остаются совместимыми.

## 8. Пост-релизная проверка

После любого production rollout:

1. открыть production web
2. проверить `GET /api/health` и `GET /api/ready`
3. пройти логин и один основной пользовательский сценарий
4. проверить, что PWA ставится и открывается

После store release дополнительно:

1. установить release build из TestFlight / internal testing
2. проверить старт приложения на чистом устройстве
3. проверить авторизацию
4. проверить, что приложение работает с production backend
5. убедиться, что version/build number совпадает с релизным планом
6. опубликовать store release notes из `docs/release-notes.md`

## Короткий чек-лист по типам релизов

### Только backend fix

1. локально проверить API
2. если менялись SQL/RLS, прогнать `npm run test:api:postgres`
3. обновить `docs/release-notes.md`, если изменение видно пользователю или
   поддержке
4. `npm run deploy:prod`
5. smoke production web и API

### Web/PWA релиз

1. `npm run ci`
2. `npm run build && npm run preview`
3. обновить `docs/release-notes.md`
4. `npm run deploy:prod`
5. проверить production web и PWA

### Полный релиз с iOS/Android

1. `npm run ci`
2. `npm run mobile:assets`, если менялся branding
3. `VITE_API_BASE_URL=<reachable-url> npm run mobile:sync`
4. обновить native version numbers
5. обновить `docs/release-notes.md`
6. `npm run deploy:prod`
7. собрать и загрузить store builds
8. проверить production web, PWA и release build на устройстве
