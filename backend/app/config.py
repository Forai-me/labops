"""Application configuration loaded from environment variables."""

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
