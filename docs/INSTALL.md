# Установка и запуск LabOps в хоумлабе

> Пошаговая инструкция, рассчитанная на то, чтобы поднять **LabOps** с нуля без лишней магии — от клонирования репозитория до подключения первых серверов и обновлений. Документ обновляется вместе с новыми версиями LabOps (актуально для **v0.5.5**).

---

## Что понадобится

1. **Сервер / одноплатник с Linux** (например, Raspberry Pi 4/5, мини-ПК, виртуальная машина Debian/Ubuntu) и установленными **Docker** + **Docker Compose** (`docker compose version`).
2. **SSH-доступ** к серверам, которыми вы хотите управлять (Linux-машины, Proxmox, Docker-ВМ и сам хост, на котором крутится LabOps).
3. *(Рекомендуется)* **Обратный прокси с HTTPS** (например, **Caddy**) и локальный домен вроде `labops.local` (через AdGuard Home, Pi-hole, роутер или `/etc/hosts`).

---

## Шаг 1. Скачайте репозиторий

Зайдите по SSH на хост, где будет работать LabOps, и клонируйте проект:

```bash
git clone https://github.com/Forai-me/labops.git
cd labops/deploy
cp .env.example .env
```

---

## Шаг 2. Настройте файл `deploy/.env`

Откройте `deploy/.env` в любом редакторе (`nano .env`). Нужно заполнить два секрета и выбрать режим сети.

### 2.1. Сгенерируйте секрет сессии (`SESSION_SECRET`)

LabOps **не запустится**, если секрет пустой, дефолтный или короче **32 символов**. Сгенерируйте случайный ключ:

```bash
openssl rand -hex 32
```

Скопируйте полученную строку в `SESSION_SECRET=...`.

### 2.2. Сгенерируйте хэш пароля администратора (`ADMIN_PASSWORD_HASH`)

Пароль в `.env` хранится не в открытом виде, а в виде хэша **Argon2**. Чтобы не ставить Python и библиотеки на хост, можно сгенерировать хэш одноразовым Docker-контейнером (замените `ВАШ_ПАРОЛЬ` на свой):

```bash
docker run --rm python:3.11-slim sh -c \
  'pip install -q argon2-cffi && python -c "from argon2 import PasswordHasher; print(PasswordHasher().hash(\"ВАШ_ПАРОЛЬ\"))"'
```

Получится строка вида `$argon2id$v=19$m=65536,t=3,p=4$...` — вставьте её целиком в `ADMIN_PASSWORD_HASH=...` (без кавычек).

### 2.3. Выберите режим сети (`LABOPS_BIND_IP` и `COOKIE_SECURE`)

Выберите один из трёх сценариев:

| Сценарий | `LABOPS_BIND_IP` | `COOKIE_SECURE` | Пояснение |
|---|---|---|---|
| **А. Caddy стоит на этом же сервере** *(рекомендуется)* | `127.0.0.1` | `true` | Порт `8000` закрыт от локальной сети, доступ только по HTTPS через Caddy |
| **Б. Caddy стоит на другом сервере в LAN** | `<IP этого сервера>` (например `10.0.0.10`) | `true` | Порт `8000` доступен по LAN для Caddy |
| **В. Быстрый запуск по HTTP без Caddy** | `<IP этого сервера>` | `false` | Вход по `http://<IP>:8000` только внутри домашней сети *(для продакшена лучше HTTPS)* |

Пример готового `deploy/.env` для **сценария А**:

```env
APP_NAME=LabOps
ADMIN_USERNAME=admin
ADMIN_PASSWORD_HASH=$argon2id$v=19$m=65536,t=3,p=4$...
SESSION_SECRET=ваш_64_символьный_ключ_из_openssl
SESSION_TTL_HOURS=24
COOKIE_SECURE=true
LABOPS_BIND_IP=127.0.0.1
SSH_KEY_PATH=/data/ssh/id_ed25519
SSH_KNOWN_HOSTS_PATH=/data/ssh/known_hosts
```

---

## Шаг 3. Соберите и запустите контейнер

Запускайте команду **именно из каталога `deploy/`**, чтобы Docker Compose подхватил файл `deploy/.env`:

```bash
cd ~/labops/deploy
docker compose up -d --build
```

> На Raspberry Pi (ARM64) первая сборка может занять 2–4 минуты — это нормально. Повторные сборки будут намного быстрее за счёт кэша слоёв.

Проверьте, что контейнер поднялся и прошёл healthcheck (обычно через 15–30 секунд):

```bash
docker compose ps
```

В колонке `STATUS` должно быть **`Up ... (healthy)`**.

Проверьте ответ API локально:

```bash
curl -s http://127.0.0.1:8000/api/health
```

Ожидаемый ответ:

```json
{"status":"ok","service":"labops"}
```

*(Если вы выбрали сценарий Б или В, подставьте свой `LABOPS_BIND_IP` вместо `127.0.0.1`.)*

---

## Шаг 4. Настройте HTTPS через Caddy *(рекомендуется)*

Добавьте блок в ваш `Caddyfile` (см. также [deploy/Caddyfile.example](../deploy/Caddyfile.example)):

```caddy
labops.local {
	tls internal

	header {
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "strict-origin-when-cross-origin"
	}

	request_body {
		max_size 16MB
	}

	reverse_proxy 127.0.0.1:8000
}
```

> Если Caddy запущен на **другом** сервере, укажите в `reverse_proxy` LAN-IP сервера с LabOps (например `10.0.0.10:8000`) и тот же IP в `LABOPS_BIND_IP` в `deploy/.env`.

Проверьте конфиг и перезагрузите Caddy:

- **Если Caddy в Docker:**
  ```bash
  docker exec caddy caddy validate --config /etc/caddy/Caddyfile
  docker exec caddy caddy reload --config /etc/caddy/Caddyfile
  ```
- **Если Caddy установлен как systemd-сервис:**
  ```bash
  sudo caddy validate --config /etc/caddy/Caddyfile
  sudo systemctl reload caddy
  ```

Убедитесь, что `labops.local` резолвится на IP сервера с Caddy (пропишите DNS-запись в AdGuard Home / Pi-hole / роутере), и проверьте:

```bash
curl -sk https://labops.local/api/health
```

---

## Шаг 5. Создайте SSH-ключ LabOps и подключите серверы

LabOps подключается ко всем серверам по SSH (без установки агентов на ноды) с помощью отдельного ключа `/data/ssh/id_ed25519` внутри Docker-тома `labops_data`.

### 5.1. Сгенерируйте ключ внутри контейнера

Выполните на хосте с LabOps:

```bash
docker exec labops python -c "
import os, asyncssh
from pathlib import Path
priv = Path('/data/ssh/id_ed25519')
pub = Path('/data/ssh/id_ed25519.pub')
priv.parent.mkdir(parents=True, exist_ok=True)
if not priv.exists():
    key = asyncssh.generate_private_key('ssh-ed25519', comment='labops')
    priv.write_bytes(key.export_private_key())
    os.chmod(priv, 0o600)
    pub.write_bytes(key.export_public_key())
    os.chmod(pub, 0o644)
print(pub.read_text().strip())
"
```

Команда выведет одну строку — **публичный ключ** вида `ssh-ed25519 AAAA... labops`. Скопируйте её.

### 5.2. Разрешите этот ключ на каждом управляемом сервере

На **каждом** сервере, которым вы хотите управлять (включая сам хост, на котором работает контейнер LabOps!), выполните под тем пользователем, под которым LabOps будет подключаться (например, `user` или `root` на Proxmox):

```bash
mkdir -p ~/.ssh
echo "ВСТАВЬТЕ_СЮДА_ПУБЛИЧНЫЙ_КЛЮЧ" >> ~/.ssh/authorized_keys
chmod 700 ~/.ssh
chmod 600 ~/.ssh/authorized_keys
```

> **Важно про сам хост LabOps:** внутри Docker-контейнера адрес `127.0.0.1` указывает на сам контейнер, а не на хост-машину. Поэтому при добавлении хост-машины в LabOps указывайте её **LAN-IP** (например `10.0.0.10`) или **`host.docker.internal`** (уже проброшено в `docker-compose.yml`).

### 5.3. Как работает проверка ключей SSH (TOFU)

LabOps использует **Trust On First Use (TOFU)**:
- При **первом** подключении к новому серверу отпечаток его SSH-ключа автоматически сохраняется в `/data/ssh/known_hosts` и фиксируется в журнале аудита (`ssh.tofu_trusted`).
- При всех последующих подключениях ключ сверяется с сохранённым. Если сервер переустанавливался и его SSH-ключ сменился, LabOps заблокирует подключение — тогда нажмите **Trust Key** или **Clear Key** в **Settings → Hosts**.

---

## Шаг 6. Первый вход и работа в интерфейсе

1. Откройте `https://labops.local` (или `http://<IP>:8000` в сценарии В).
2. Войдите под `ADMIN_USERNAME` и паролем из Шага 2.2.
3. Перейдите в **Settings → Hosts** и добавьте ваши серверы (`name`, `hostname` / IP, `port: 22`, `username`). При включённой опции автоопределения (или по кнопке **Probe**) LabOps сам проверит наличие Docker, Proxmox и GPIO.
4. Откройте **Nodes** — нажмите **Refresh All**: все настроенные ноды должны стать **`online`** с метриками CPU, RAM, диска и температуры.
5. *(Рекомендуется)* В **Settings → Security & 2FA** включите **2FA (TOTP)** — отсканируйте локально сгенерированный QR-код в Google Authenticator / Aegis / 1Password / Bitwarden.

### Полезно знать про права SFTP (`Read-Only (root)`)

LabOps сознательно **не обходит права Linux через `sudo` в SFTP**:
- Свои файлы (проекты, `~/homelab`, домашние конфиги) можно редактировать прямо в браузере с просмотром Diff и автобэкапом в SQLite.
- Системные файлы, принадлежащие `root` (например `/etc/fstab` или `/etc/systemd/system/...`), открываются в режиме **`Read-Only (root)`** — их можно безопасно смотреть, а менять лучше через встроенный **Terminal** с `sudo` или через GitOps.

### Подключение виджета в Homepage (`GET /api/summary`)

Чтобы вывести сводку по нодам и контейнерам LabOps на дашборде **Homepage** без отключения 2FA:
1. В LabOps откройте **Settings → Security & 2FA** и в карточке **Read-Only API Tokens (Homepage)** создайте новый токен (он показывается один раз; в SQLite хранится только его SHA-256 хэш, а доступ ограничен строго эндпоинтом `GET /api/summary`).
2. Раскройте готовый сниппет **Homepage `services.yaml` example** прямо в карточке (уже включает прозрачную иконку `/logo-transparent.png` и подсказку по `url`) и перенесите его в конфиг Homepage (с вашим URL и токеном `Bearer lo_sum_...`).
3. Для отображения кнопки **`Open UI ↗`** на карточках контейнеров во вкладке **Docker** добавьте контейнеру label `homepage.href` или `labops.url` (с абсолютным `http://` или `https://` адресом).

---

## Шаг 7. Бэкап и безопасное обновление LabOps

Все данные панели (SQLite-база с хостами, заметками GPIO, быстрыми командами, бэкапами файлов и SSH-ключ в `/data/ssh/`) лежат в одном Docker-томе `labops_data`.

### Сделать бэкап тома

```bash
docker run --rm -v deploy_labops_data:/data -v "$PWD":/backup alpine \
  tar czf /backup/labops_data_$(date +%F).tar.gz /data
```

*(Имя тома можно уточнить командой `docker volume ls | grep labops`.)*

### Обновиться до новой версии

Если используется готовый образ из `ghcr.io`:
```bash
cd ~/labops/deploy
docker compose pull
docker compose up -d
docker compose ps
```

Если собираете локально из исходников:
```bash
cd ~/labops
git pull
cd deploy
docker compose up -d --build
docker compose ps
```

База данных и SSH-ключи сохранятся в томе `labops_data`, а миграции SQLite применятся автоматически при старте.

---

## Шаг 8. Частые проблемы и решения (Troubleshooting)

| Симптом | Причина | Решение |
|---|---|---|
| Контейнер постоянно перезапускается, в `docker compose logs` ошибка про `SESSION_SECRET` | Секрет короче 32 символов или оставлено дефолтное значение | Сгенерируйте новый ключ `openssl rand -hex 32` и запишите в `deploy/.env` |
| `502 Bad Gateway` при открытии через Caddy | `LABOPS_BIND_IP` в `.env` не совпадает с адресом в `reverse_proxy` Caddy (или `docker compose` запускался не из `deploy/`) | Проверьте `docker compose ps` (колонка `PORTS`) и приведите `LABOPS_BIND_IP` и `Caddyfile` в соответствие, затем `cd deploy && docker compose up -d` |
| На карточке ноды `Permission denied for user ...` | Публичный ключ `/data/ssh/id_ed25519.pub` не добавлен в `~/.ssh/authorized_keys` на ноде, либо сбиты права доступа | Выполните Шаг 5.2 и проверьте `chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys` (и владельца `chown -R user:user ~/.ssh`) |
| При входе по `http://...` сессия сразу сбрасывается | В `deploy/.env` стоит `COOKIE_SECURE=true`, а браузер открывает страницу без HTTPS | Заходите через HTTPS (Caddy) либо для локального HTTP поставьте `COOKIE_SECURE=false` и выполните `docker compose up -d` |
| В веб-терминале не принимается вставленный пароль `sudo` | Терминал отправляет bracketed-paste последовательности вокруг вставленного текста | Используйте кнопку **Clean Paste** на панели терминала |
| На ВМ в карточке ноды температура показывает `—` | У виртуальной машины обычно нет проброшенных аппаратных датчиков температуры | Это нормальное поведение для ВМ; физические хосты читают `cpu_thermal` / `coretemp` / `k10temp` |
