"""SQLite database initialization and connection helpers."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import aiosqlite

from app.config import settings

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS hosts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    hostname TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    os_family TEXT NOT NULL DEFAULT 'linux',
    has_docker INTEGER NOT NULL DEFAULT 0,
    has_proxmox INTEGER NOT NULL DEFAULT 0,
    has_gpio INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE IF NOT EXISTS quick_commands (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT NOT NULL,
    command TEXT NOT NULL,
    host_filter TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE IF NOT EXISTS protected_paths (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path_prefix TEXT NOT NULL UNIQUE,
    reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS file_backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host_id INTEGER NOT NULL,
    path TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    FOREIGN KEY (host_id) REFERENCES hosts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_file_backups_host_path
ON file_backups (host_id, path, id DESC);

CREATE TABLE IF NOT EXISTS gpio_notes (
    host_id INTEGER NOT NULL,
    pin_number INTEGER NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    PRIMARY KEY (host_id, pin_number),
    FOREIGN KEY (host_id) REFERENCES hosts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE IF NOT EXISTS revoked_sessions (
    jti TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    revoked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_revoked_sessions_exp
ON revoked_sessions (expires_at);

CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL DEFAULT 'summary:read',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS file_bookmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host_id INTEGER NOT NULL,
    path TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    UNIQUE(host_id, path),
    FOREIGN KEY (host_id) REFERENCES hosts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS wol_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    mac_address TEXT NOT NULL,
    ip_address TEXT NOT NULL DEFAULT '',
    broadcast TEXT NOT NULL DEFAULT '255.255.255.255',
    port INTEGER NOT NULL DEFAULT 9,
    relay_host_id INTEGER,
    host_id INTEGER UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    last_wake_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    FOREIGN KEY (relay_host_id) REFERENCES hosts(id) ON DELETE SET NULL,
    FOREIGN KEY (host_id) REFERENCES hosts(id) ON DELETE SET NULL
);
"""

DEFAULT_COMMANDS = [
    ("Disk Usage", "df -h", "", 10),
    ("Memory", "free -h", "", 20),
    ("Docker PS", "docker ps --format 'table {{.Names}}\\t{{.Status}}\\t{{.Ports}}'", "", 30),
    ("Uptime & Load", "uptime", "", 40),
    ("Listening Ports", "ss -tulpn", "", 50),
]

AUDIT_MAX_ROWS = 2000

DEFAULT_PROTECTED_PATHS = [
    ("/etc", "System configuration directory"),
    ("/boot", "Bootloader and kernel files"),
    ("/usr", "System binaries and libraries"),
    ("/bin", "Essential user binaries"),
    ("/sbin", "Essential system binaries"),
    ("/lib", "Essential shared libraries"),
]


def utc_now_iso() -> str:
    """Return the current UTC timestamp in ISO-8601 format ending with 'Z'."""
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


async def _configure_connection(db: aiosqlite.Connection) -> None:
    """Apply required per-connection SQLite PRAGMAs."""
    await db.execute("PRAGMA foreign_keys = ON")
    await db.execute("PRAGMA busy_timeout = 5000")


async def init_db() -> None:
    """Create database tables, apply PRAGMAs/migrations, and seed defaults."""
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    async with aiosqlite.connect(settings.db_path) as db:
        await _configure_connection(db)

        cursor = await db.execute("PRAGMA auto_vacuum")
        av_row = await cursor.fetchone()
        if av_row is None or av_row[0] != 2:
            await db.execute("PRAGMA auto_vacuum = INCREMENTAL")
            await db.commit()
            await db.execute("VACUUM")

        await db.execute("PRAGMA journal_mode = WAL")
        await db.executescript(SCHEMA_SQL)

        uv_cursor = await db.execute("PRAGMA user_version")
        uv_row = await uv_cursor.fetchone()
        user_version = int(uv_row[0]) if uv_row else 0
        if user_version < 1:
            for table, col in (
                ("hosts", "created_at"),
                ("quick_commands", "created_at"),
                ("file_backups", "created_at"),
                ("gpio_notes", "updated_at"),
                ("audit_logs", "created_at"),
            ):
                await db.execute(
                    f"UPDATE {table} SET {col} = replace({col}, ' ', 'T') || 'Z' "
                    f"WHERE length({col}) = 19 AND substr({col}, 11, 1) = ' ' "
                    f"AND {col} NOT LIKE '%Z'"
                )
            await db.execute("PRAGMA user_version = 1")

        if user_version < 2:
            hosts_cols_cursor = await db.execute("PRAGMA table_info(hosts)")
            hosts_cols = {row[1] for row in await hosts_cols_cursor.fetchall()}
            added_profile_cols = False
            for col_name, col_def in (
                ("os_family", "TEXT NOT NULL DEFAULT 'linux'"),
                ("has_docker", "INTEGER NOT NULL DEFAULT 0"),
                ("has_proxmox", "INTEGER NOT NULL DEFAULT 0"),
                ("has_gpio", "INTEGER NOT NULL DEFAULT 0"),
            ):
                if col_name not in hosts_cols:
                    await db.execute(f"ALTER TABLE hosts ADD COLUMN {col_name} {col_def}")
                    added_profile_cols = True

            gpio_cols_cursor = await db.execute("PRAGMA table_info(gpio_notes)")
            gpio_cols = {row[1] for row in await gpio_cols_cursor.fetchall()}
            if "host_id" not in gpio_cols:
                first_host_cursor = await db.execute("SELECT id FROM hosts ORDER BY id ASC LIMIT 1")
                first_host_row = await first_host_cursor.fetchone()
                first_host_id = int(first_host_row[0]) if first_host_row else None

                notes_cursor = await db.execute(
                    "SELECT pin_number, label, note, updated_at FROM gpio_notes"
                )
                legacy_notes = await notes_cursor.fetchall()

                await db.execute("ALTER TABLE gpio_notes RENAME TO gpio_notes_v1")
                await db.execute(
                    """
                    CREATE TABLE gpio_notes (
                        host_id INTEGER NOT NULL,
                        pin_number INTEGER NOT NULL,
                        label TEXT NOT NULL DEFAULT '',
                        note TEXT NOT NULL DEFAULT '',
                        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                        PRIMARY KEY (host_id, pin_number),
                        FOREIGN KEY (host_id) REFERENCES hosts(id) ON DELETE CASCADE
                    )
                    """
                )
                if first_host_id is not None and legacy_notes:
                    await db.executemany(
                        "INSERT INTO gpio_notes (host_id, pin_number, label, note, updated_at) "
                        "VALUES (?, ?, ?, ?, ?)",
                        [
                            (first_host_id, row[0], row[1], row[2], row[3])
                            for row in legacy_notes
                        ],
                    )
                    await db.execute(
                        "UPDATE hosts SET has_gpio = 1 WHERE id = ?",
                        (first_host_id,),
                    )
                await db.execute("DROP TABLE gpio_notes_v1")

            if added_profile_cols:
                await db.execute("UPDATE hosts SET has_docker = 1")

            await db.execute("PRAGMA user_version = 2")

        if user_version < 3:
            await db.execute(
                """
                CREATE TABLE IF NOT EXISTS api_tokens (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    token_prefix TEXT NOT NULL,
                    token_hash TEXT NOT NULL UNIQUE,
                    scope TEXT NOT NULL DEFAULT 'summary:read',
                    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                    last_used_at TEXT
                )
                """
            )
            await db.execute("PRAGMA user_version = 3")

        if user_version < 4:
            await db.execute(
                """
                CREATE TABLE IF NOT EXISTS file_bookmarks (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    host_id INTEGER NOT NULL,
                    path TEXT NOT NULL,
                    label TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                    UNIQUE(host_id, path),
                    FOREIGN KEY (host_id) REFERENCES hosts(id) ON DELETE CASCADE
                )
                """
            )
            await db.execute("PRAGMA user_version = 4")

        if user_version < 5:
            await db.execute(
                """
                CREATE TABLE IF NOT EXISTS wol_devices (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL UNIQUE,
                    mac_address TEXT NOT NULL,
                    ip_address TEXT NOT NULL DEFAULT '',
                    broadcast TEXT NOT NULL DEFAULT '255.255.255.255',
                    port INTEGER NOT NULL DEFAULT 9,
                    relay_host_id INTEGER,
                    host_id INTEGER UNIQUE,
                    description TEXT NOT NULL DEFAULT '',
                    last_wake_at TEXT,
                    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                    FOREIGN KEY (relay_host_id) REFERENCES hosts(id) ON DELETE SET NULL,
                    FOREIGN KEY (host_id) REFERENCES hosts(id) ON DELETE SET NULL
                )
                """
            )
            await db.execute("PRAGMA user_version = 5")

        cursor = await db.execute("SELECT COUNT(*) FROM quick_commands")
        row = await cursor.fetchone()
        if row and row[0] == 0:
            now = utc_now_iso()
            await db.executemany(
                "INSERT INTO quick_commands "
                "(label, command, host_filter, sort_order, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                [(lbl, cmd, hf, so, now) for lbl, cmd, hf, so in DEFAULT_COMMANDS],
            )

        cursor = await db.execute("SELECT COUNT(*) FROM protected_paths")
        row = await cursor.fetchone()
        if row and row[0] == 0:
            await db.executemany(
                "INSERT OR IGNORE INTO protected_paths (path_prefix, reason) VALUES (?, ?)",
                DEFAULT_PROTECTED_PATHS,
            )

        await db.commit()


@asynccontextmanager
async def get_db() -> AsyncIterator[aiosqlite.Connection]:
    """Yield an async SQLite connection with Row factory and PRAGMAs enabled."""
    db = await aiosqlite.connect(settings.db_path)
    db.row_factory = aiosqlite.Row
    try:
        await _configure_connection(db)
        yield db
    finally:
        await db.close()


async def record_audit(username: str, action: str, target: str = "", detail: str = "") -> None:
    """Append an action entry to the SQLite audit log and rotate old entries."""
    async with get_db() as db:
        await db.execute(
            "INSERT INTO audit_logs (username, action, target, detail, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (username, action, target, detail, utc_now_iso()),
        )
        await db.execute(
            "DELETE FROM audit_logs WHERE id NOT IN "
            "(SELECT id FROM audit_logs ORDER BY id DESC LIMIT ?)",
            (AUDIT_MAX_ROWS,),
        )
        await db.commit()
