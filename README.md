# 💬 LiteChat — лёгкий мессенджер с кодами друзей

Простой мессенджер без номера телефона, почты и паролей: зарегистрировались по имени → получили короткий код вида `A3F9-K2M7` → ввели код друга → общаетесь.

[![Build & Publish](https://github.com/artemichbud14-create/mytest/actions/workflows/build.yml/badge.svg)](https://github.com/artemichbud14-create/mytest/actions/workflows/build.yml)
[![Release](https://img.shields.io/github/v/release/artemichbud14-create/mytest?label=%D0%A1%D0%BA%D0%B0%D1%87%D0%B0%D1%82%D1%8C)](https://github.com/artemichbud14-create/mytest/releases/latest)

## ⬇️ Готовые приложения

| Платформа | Ссылка | Как запустить |
|---|---|---|
| 🪟 **Windows 10 / 11 (x64)** | [**Скачать LiteChat.exe**](https://github.com/artemichbud14-create/mytest/releases/latest/download/LiteChat.exe) | Один файл (~600 КБ), **установка не нужна** — скачайте и запустите |
| 🤖 **Android 7.0+** | [**Скачать LiteChat.apk**](https://github.com/artemichbud14-create/mytest/releases/latest/download/LiteChat.apk) | Один файл (~340 КБ): откройте на телефоне и разрешите установку из источника |
| 🌐 **Открыть прямо в браузере** | [**Запустить веб-версию LiteChat →**](https://htmlpreview.github.io/?https://github.com/artemichbud14-create/mytest/blob/main/index.html) | Уже захощено из этого репозитория — работает сразу, без установки |
| 📄 **Веб-версия одним файлом** | [Скачать LiteChat.html](https://github.com/artemichbud14-create/mytest/releases/latest/download/LiteChat.html) | Автономный HTML для любого статического HTTPS-хостинга |
| 🔐 **Контрольные суммы** | [SHA256SUMS.txt](https://github.com/artemichbud14-create/mytest/releases/latest/download/SHA256SUMS.txt) | Проверка целостности скачанных файлов |

> 💡 Хотите собственный адрес `https://artemichbud14-create.github.io/mytest/`? Откройте **Settings → Pages → Build and deployment → Source: GitHub Actions** — workflow уже настроен и опубликует сайт автоматически при следующем запуске (токен CI не имеет права сам менять настройки Pages).

> Все версии (Windows, Android и браузер) полностью совместимы между собой: можно писать с телефона на ПК и наоборот.

## 🚀 Как пользоваться

1. **Регистрация за 5 секунд:** введите своё имя и нажмите **«Создать аккаунт»**.
2. **Ваш код друга:** приложение покажет личный код (например `K7M2-9P4X`). Нажмите **«Поделиться»** и отправьте его другу любым способом.
3. **Добавить друга:** введите код друга в поле **«Код друга»** — приложение само подставит дефис и найдёт пользователя. Нажмите **«Чат»** и напишите первое сообщение.
4. **У друга чат появится автоматически** — ему не нужно вводить ваш код в ответ.
5. **Перенос аккаунта:** в **Настройки → Резервная копия аккаунта** сохраните ключ `LC1-…`. С его помощью можно войти на другом устройстве с тем же кодом друга, и история подтянется автоматически.

## ☁️ Где хостится сервер

**На вашем ПК ничего запускать не нужно.**
- **Интерфейс** встроен прямо в `.exe` и `.apk` (запускается мгновенно и работает без скачивания страниц), а веб-версия публикуется на GitHub.
- **Доставка сообщений** идёт через публичные облачные MQTT-брокеры по защищённому WebSocket (WSS): EMQX, HiveMQ и Mosquitto. Клиент подключается к ним параллельно и автоматически переключается при сбое любого из них.
- **Офлайн-синхронизация:** последние 120 сообщений каждого чата хранятся в зашифрованном виде в retained-журнале на сервере, поэтому сообщения, отправленные пока вы были офлайн, дойдут при открытии приложения.

## 🔐 Приватность

- **Сквозное шифрование:** ECDH на кривой P-256 + AES-256-GCM (WebCrypto). Текст сообщений, история и приглашения в чат на сервере хранятся только в зашифрованном виде.
- **Код = отпечаток ключа:** код друга — это 40 бит хеша SHA-256 публичного ключа. Подделать чужой профиль под ваш код невозможно без вашего приватного ключа.
- **Минимум разрешений:** Android-приложению нужен только доступ в интернет — никаких контактов, геолокации, камеры или микрофона.

> ℹ️ При первом запуске Windows SmartScreen или Android Play Protect могут показать предупреждение: сборки подписаны самоподписанным сертификатом, а не платным сертификатом издателя Microsoft / Google Play. Нажмите «Подробнее → Выполнить в любом случае» (Windows) или «Установить» (Android).

## 🛠 Структура проекта и сборка из исходников

```text
web/                # UI + криптография (core.js) + локальное хранилище (store.js) + MQTT-движок (network.js)
windows/            # Нативная оболочка Windows (.NET Framework 4.8 + WebView2, один .exe без внешних DLL)
android/            # Нативная оболочка Android (Java + WebViewAssetLoader, подписанный APK)
scripts/            # Сборка веб-версии, генерация иконок/ключа, unit/DOM/E2E тесты, Playwright-скриншоты
.github/workflows/  # CI: тесты → проверка живых серверов → сборка .exe и .apk → GitHub Release
```

```bash
npm ci
npm test              # модульные тесты протокола + сборка + DOM-тест интерфейса
npm run build         # dist/web/ + автономный dist/LiteChat.html + корневой index.html
npm run test:e2e      # живой тест двух пользователей через реальные облачные серверы
npm run screenshots   # скриншоты ПК/телефон через Playwright (нужен npx playwright install chromium)
```

Сборка Windows (на машине с Windows и .NET SDK 8):
```powershell
Copy-Item dist/web/* windows/webroot -Recurse -Force
dotnet build windows/LiteChat.csproj -c Release
# Готово: windows/bin/Release/net48/LiteChat.exe
```

Сборка Android (JDK 17 + Android SDK 34):
```bash
mkdir -p android/app/src/main/assets/www
cp -r dist/web/. android/app/src/main/assets/www/
cd android && ./gradlew assembleRelease
# Готово: android/app/build/outputs/apk/release/app-release.apk
```
