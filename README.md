<p align="center">
  <img src="frontend/public/logo.png" alt="LabOps Logo" width="110" />
</p>

<h1 align="center">LabOps</h1>

<p align="center">
  Легковесная open-source (MIT) agentless-панель управления домашней лабораторией поверх SSH и SFTP.<br/>
  Работает на десктопе и смартфоне, не требует агентов на нодах и укладывается в ~256 MB RAM.
</p>

<p align="center">
  <strong>Статус:</strong> Public Beta (<code>v0.6.0</code>) · <strong>Лицензия:</strong> <a href="LICENSE">MIT</a>
</p>

---

## Быстрый старт

Подробная пошаговая инструкция по установке, настройке `.env`, Caddy HTTPS, SSH-ключей, 2FA с QR-кодом и бэкапам:
- **[Инструкция по установке и настройке (`docs/INSTALL.md`)](docs/INSTALL.md)**
- **[Дорожная карта развития (`ROADMAP.md`)](ROADMAP.md)**

Короткий вариант (готовый multi-arch образ `linux/amd64` + `linux/arm64` из GHCR):

```bash
git clone https://github.com/Forai-me/labops.git
cd labops/deploy
cp .env.example .env
# Заполните ADMIN_PASSWORD_HASH и SESSION_SECRET (>= 32 символа) в deploy/.env
docker compose up -d
# Или собрать локально из исходников: docker compose up -d --build
```

---

## Основные возможности (v0.6.0)

- **Аутентификация и безопасность:** вход на базе Argon2, подписанные `HttpOnly`-сессии с отзывом и привязкой к версии хэша пароля, ограниченный rate limiter (включая `2FA` и реальный IP за доверенным прокси), CSRF/Origin-проверка, TOTP **2FA с локальной генерацией QR-кода** в браузере и копированием секрета в 1 клик.
- **Профили хостов и мульти-хост изоляция:** расширяемая модель узлов (`os_family`, `has_docker`, `has_proxmox`, `has_gpio`) с автоопределением возможностей по SSH (`Probe`, включая Windows OpenSSH) и ручными переключателями в настройках; фильтрация хостов во вкладках Docker и GPIO, привязка заметок GPIO к конкретному хосту (`host_id`).
- **Универсальный Wake-on-LAN:** отдельная таблица `wol_devices` в *Settings → Wake-on-LAN* (поддержка как SSH-хостов, так и standalone-устройств вроде NAS без SSH), отправка magic packet через always-on Linux relay-ноду по SSH (без `network_mode: host`), автоопределение MAC по IP через `ip neigh` и проверка доступности (ICMP с fallback на активный ARP-статус для Windows Firewall).
- **Поддержка Windows-хостов и GPU:** PowerShell-метрики (`-EncodedCommand`, UTF-8) для CPU, RAM и дисков, мониторинг видеокарты через `nvidia-smi` (загрузка, температура, VRAM), безопасные отложенные кнопки питания (`Sleep` / `Reboot` / `Shutdown` с подтверждением), нормализация Windows SFTP-путей (`/C:/...`) и аккуратная заглушка для Linux-only вкладок во вкладке *System*.
- **Дашборд нод и режимы отображения:** мониторинг серверов по SSH с долгоживущим пулом соединений (`SSHConnectionPool`), проверкой ключей **TOFU** (`known_hosts`), общим выбором хоста между разделами (`useSelectedHost`) и отменой устаревших запросов (`AbortController`). В *Settings → Appearance* доступны два режима сетки: **Featured Node** (выбранная нода на всю ширину с кольцевыми диаграммами дисков на десктопе, полосами на узких экранах и GPU-блоком над кнопками) и **Compact Uniform** (одинаковая высота карточек с раскрытием дополнительных дисков).
- **SFTP-проводник и многовкладочный редактор (VS Code-lite):**
  - Раскрываемое дерево директорий с ленивой подгрузкой, кнопкой быстрого перехода в домашнюю папку (`~`) и цветными иконками VS Code Symbols (`@react-symbols/icons`, MIT).
  - Несколько открытых файлов во вкладках (в том числе с разных хостов) с индикатором правок (`●`), защитой `beforeunload`, сохранением по `Ctrl+S` (Diff Preview) и портретным полноэкранным просмотром с переносом строк (`Wrap`) на смартфоне.
  - Светлая и тёмная темы CodeMirror 6 + подсветка синтаксиса для YAML, Python, JSON, Markdown, JS/TS, HTML/CSS, SQL, TOML, `.env`/`.ini`/`.service`, `Caddyfile`, `Dockerfile`, Nginx и Shell.
  - Переход **«Terminal here»** в выбранную директорию прямо из проводника или открытого файла.
  - Честная модель прав `Read-Only (root)` без обхода через `sudo`, настраиваемые защищённые пути, потоковая загрузка/скачивание, атомарная запись с сохранением прав, автобэкапы в SQLite (WAL) с откатом в 1 клик, валидация YAML / JSON / `Caddyfile`.
- **Веб-терминал:** мультивкладочный `xterm.js` поверх WebSocket SSH/PTY с разделением бинарных PTY-фреймов и JSON-управления (`resize` с лимитами, `ping`/`pong` и idle-таймаутом), keep-alive при переключении разделов, удобный Copy/Paste, **«Clean Paste»** без bracketed-paste для паролей `sudo`, фильтрация быстрых команд по `host_filter`, режим вставки без немедленного Enter и мобильная панель спецклавиш с кнопкой **Output**.
- **Raspberry Pi / SBC GPIO:** визуальная схема 40-пинового разъёма, сохраняемые per-host заметки и безопасное read-only чтение состояний через `pinctrl`.
- **Docker, Compose-стеки и `Open UI ↗`:** управление контейнерами с подтверждениями и логами, обнаружение Docker Compose-стеков с переходом к редактированию `docker-compose.yml` прямо в редакторе LabOps, потоковый `docker compose pull && up -d` и ссылки `Open UI ↗` на карточках контейнеров из labels `labops.url` / `homepage.href`.
- **Панель Proxmox VE (VM и LXC):** просмотр QEMU-ВМ и LXC-контейнеров по SSH (`pvesh` JSON + fallback `qm`/`pct`), метрики CPU/RAM/Disk/Uptime и безопасное управление `Start` / `Shutdown` / `Reboot` / `Force Stop` с подтверждениями.
- **Systemd, Cron и обновления ОС (`apt`):** управление сервисами, `journalctl`-логи в едином модальном окне, просмотр `cron`, проверка доступных обновлений `apt` (с выделением `security` и флагом `reboot-required`) и запуск интерактивного `apt upgrade` в новой вкладке терминала.
- **Интеграция с `Homepage`:** агрегированный эндпоинт `GET /api/summary` (15-секундный TTL-кэш) под отдельным read-only Bearer API-токеном (SHA-256 хэш в SQLite, скоуп строго `summary:read`), прозрачный логотип `/logo-transparent.png` и готовый YAML-сниппет в настройках.
- **Настройки, темы оформления и мобильный UX:** модульные разделы настроек (*Hosts*, *Security & 2FA + API Tokens*, *Quick Commands*, *Protected Paths*, *Appearance*, *Audit Log* с авто-ротацией), переключение тем **Dark / Light / System** (включая «Keep terminal dark»), ленивая загрузка вкладок и мобильная нижняя навигация (`Nodes`, `Files`, `Docker`, `Terminal`, `More`).

---

## Структура проекта

- `backend/` — FastAPI-сервер (AsyncSSH-пул, SFTP `file_service`, WebSocket PTY, SQLite WAL + `PRAGMA user_version` миграции, раздача SPA)
- `frontend/` — React + TypeScript + Vite + Tailwind CSS + CodeMirror 6 + `xterm.js` + `@react-symbols/icons` (MIT) / `lucide-react` (ISC)
- `deploy/` — `Dockerfile` (multi-stage с `npm ci`), `docker-compose.yml` (`cap_drop: [ALL]`, `no-new-privileges`, `HEALTHCHECK`), `Caddyfile.example`, `.env.example`
- `docs/` — [инструкция по установке и эксплуатации](docs/INSTALL.md)
- `.github/workflows/` — CI (`ruff`, `pytest`, `tsc`, `vite build`, `docker build`) и автопубликация multi-arch образов (`linux/amd64` + `linux/arm64`) в `ghcr.io/forai-me/labops` по тегам `v*`

---

## Лицензия

Проект распространяется под лицензией **[MIT](LICENSE)**.
