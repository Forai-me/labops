<p align="center">
  <img src="frontend/public/logo.png" alt="LabOps Logo" width="110" />
</p>

<h1 align="center">LabOps</h1>

<p align="center">
  Легковесная open-source (MIT) agentless-панель управления домашней лабораторией поверх SSH и SFTP.<br/>
  Работает на десктопе и смартфоне, не требует агентов на нодах и укладывается в ~256 MB RAM.
</p>

<p align="center">
  <strong>Статус:</strong> Public Beta (<code>v0.4.0</code>) · <strong>Лицензия:</strong> <a href="LICENSE">MIT</a>
</p>

---

## Быстрый старт

Подробная пошаговая инструкция по установке, настройке `.env`, Caddy HTTPS, SSH-ключей, 2FA с QR-кодом и бэкапам:
- **[Инструкция по установке и настройке (`docs/INSTALL.md`)](docs/INSTALL.md)**
- **[Дорожная карта развития (`ROADMAP.md`)](ROADMAP.md)**

Короткий вариант (если Docker и Caddy уже готовы):

```bash
git clone https://github.com/Forai-me/labops.git
cd labops/deploy
cp .env.example .env
# Заполните ADMIN_PASSWORD_HASH и SESSION_SECRET (>= 32 символа) в deploy/.env
docker compose up -d --build
```

---

## Основные возможности (v0.4.0)

- **Аутентификация и безопасность:** вход на базе Argon2, подписанные `HttpOnly`-сессии с отзывом и привязкой к версии хэша пароля, ограниченный rate limiter (включая `2FA` и реальный IP за доверенным прокси), CSRF/Origin-проверка, TOTP **2FA с локальной генерацией QR-кода** в браузере и копированием секрета в 1 клик.
- **Профили хостов и мульти-хост изоляция:** расширяемая модель узлов (`os_family`, `has_docker`, `has_proxmox`, `has_gpio`) с автоопределением возможностей по SSH (`Probe`) и ручными переключателями в настройках; фильтрация хостов во вкладках Docker и GPIO, привязка заметок GPIO к конкретному хосту (`host_id`).
- **Дашборд нод и единый контекст хоста:** мониторинг серверов по SSH с долгоживущим пулом соединений (`SSHConnectionPool`), проверкой ключей **TOFU** (`known_hosts`), общим выбором хоста между разделами (`useSelectedHost`) и отменой устаревших запросов (`AbortController`) — CPU load, RAM (`MemAvailable`), диск, аптайм и датчики температуры (`cpu_thermal`, `coretemp`, `k10temp`).
- **SFTP-проводник и многовкладочный редактор (VS Code-lite):**
  - Раскрываемое дерево директорий с ленивой подгрузкой, кнопкой быстрого перехода в домашнюю папку (`~`) и цветными иконками VS Code Symbols (`@react-symbols/icons`, MIT).
  - Несколько открытых файлов во вкладках (в том числе с разных хостов) с индикатором правок (`●`), защитой `beforeunload`, сохранением по `Ctrl+S` (Diff Preview) и портретным полноэкранным просмотром с переносом строк (`Wrap`) на смартфоне.
  - Светлая и тёмная темы CodeMirror 6 + подсветка синтаксиса для YAML, Python, JSON, Markdown, JS/TS, HTML/CSS, SQL, TOML, `.env`/`.ini`/`.service`, `Caddyfile`, `Dockerfile`, Nginx и Shell.
  - Переход **«Terminal here»** в выбранную директорию прямо из проводника или открытого файла.
  - Честная модель прав `Read-Only (root)` без обхода через `sudo`, настраиваемые защищённые пути, потоковая загрузка/скачивание, атомарная запись с сохранением прав, автобэкапы в SQLite (WAL) с откатом в 1 клик, валидация YAML / JSON / `Caddyfile`.
- **Веб-терминал:** мультивкладочный `xterm.js` поверх WebSocket SSH/PTY с разделением бинарных PTY-фреймов и JSON-управления (`resize` с лимитами, `ping`/`pong` и idle-таймаутом), keep-alive при переключении разделов, удобный Copy/Paste, **«Clean Paste»** без bracketed-paste для паролей `sudo`, фильтрация быстрых команд по `host_filter`, режим вставки без немедленного Enter и мобильная панель спецклавиш с кнопкой **Output**.
- **Raspberry Pi / SBC GPIO:** визуальная схема 40-пинового разъёма, сохраняемые per-host заметки и безопасное read-only чтение состояний через `pinctrl`.
- **Docker, Systemd и защита от ошибок:** подтверждения на `stop`/`restart` контейнеров/сервисов и удаление записей, независимое состояние занятости по каждому элементу, `journalctl`-логи в едином модальном окне с автоскроллом и закрытием по `Esc`, просмотр `cron`.
- **Настройки, темы оформления и мобильный UX:** структурированные разделы настроек (*Hosts*, *Security & 2FA*, *Quick Commands*, *Protected Paths*, *Appearance*, *Audit Log* с авто-ротацией), переключение тем **Dark / Light / System** (включая опцию «Keep terminal dark») и адаптированная мобильная нижняя навигация (`Nodes`, `Files`, `Docker`, `Terminal`, `More`).

---

## Структура проекта

- `backend/` — FastAPI-сервер (AsyncSSH-пул, SFTP `file_service`, WebSocket PTY, SQLite WAL + `PRAGMA user_version` миграции, раздача SPA)
- `frontend/` — React + TypeScript + Vite + Tailwind CSS + CodeMirror 6 + `xterm.js` + `@react-symbols/icons` (MIT) / `lucide-react` (ISC)
- `deploy/` — `Dockerfile` (multi-stage с `npm ci`), `docker-compose.yml` (`cap_drop: [ALL]`, `no-new-privileges`, `HEALTHCHECK`), `Caddyfile.example`, `.env.example`
- `docs/` — [инструкция по установке и эксплуатации](docs/INSTALL.md)
- `.github/workflows/` — CI (`ruff`, `pytest`, `tsc`, `vite build`, `docker build`)

---

## Лицензия

Проект распространяется под лицензией **[MIT](LICENSE)**.
