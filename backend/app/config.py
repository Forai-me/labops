"""Application configuration loaded from environment variables."""

import ipaddress
from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime settings for LabOps."""

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "LabOps"
    data_dir: Path = Path("/data")
    static_dir: Path = Path("/app/static")
    ssh_key_path: Path = Path("/data/ssh/id_ed25519")
    ssh_known_hosts_path: Path = Path("/data/ssh/known_hosts")

    admin_username: str = "admin"
    admin_password_hash: str = ""
    session_secret: str = "change-me-in-env"
    session_ttl_hours: int = 24
    cookie_secure: bool = False
    rate_limit_max_attempts: int = 5
    rate_limit_window_seconds: int = 60
    # Comma-separated IPs/CIDRs of reverse proxies allowed to set X-Forwarded-* headers.
    # 172.16.0.0/12 covers the Docker bridge gateway seen when Caddy on the same host
    # reaches the container through the 127.0.0.1 port binding.
    trusted_proxies: str = "127.0.0.0/8,::1/128,172.16.0.0/12"
    docs_enabled: bool = False

    @property
    def db_path(self) -> Path:
        """Return the SQLite database file path."""
        return self.data_dir / "labops.db"


INVALID_SESSION_SECRETS = frozenset(
    {"", "change-me-in-env", "replace-with-random-secret"}
)


def validate_runtime_settings() -> None:
    """Validate security-critical settings at application startup."""
    secret = settings.session_secret.strip()
    if secret in INVALID_SESSION_SECRETS or len(secret) < 32:
        raise RuntimeError(
            "SESSION_SECRET must be at least 32 characters and not a default placeholder."
        )


settings = Settings()


@lru_cache(maxsize=8)
def _parse_trusted_networks(
    raw: str,
) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for part in raw.split(","):
        item = part.strip()
        if not item:
            continue
        try:
            networks.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            continue
    return tuple(networks)


def is_trusted_proxy(host: str | None) -> bool:
    """Return True if the direct peer address belongs to a configured trusted proxy."""
    if not host:
        return False
    if host == "localhost":
        host = "127.0.0.1"
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return any(addr in net for net in _parse_trusted_networks(settings.trusted_proxies))
