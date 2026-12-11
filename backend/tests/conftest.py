"""Shared pytest fixtures for LabOps backend tests."""

import asyncio
from collections.abc import Iterator
from pathlib import Path

import pytest
from argon2 import PasswordHasher
from fastapi.testclient import TestClient

from app.auth import rate_limiter
from app.config import settings
from app.db import init_db
from app.main import app
from app.ssh_service import ssh_pool


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    """Provide an isolated TestClient backed by a temporary SQLite database."""
    ph = PasswordHasher()
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(settings, "ssh_known_hosts_path", tmp_path / "ssh" / "known_hosts")
    monkeypatch.setattr(settings, "ssh_key_path", tmp_path / "ssh" / "id_ed25519")
    monkeypatch.setattr(settings, "admin_username", "admin")
    monkeypatch.setattr(settings, "admin_password_hash", ph.hash("super-secret"))
    monkeypatch.setattr(settings, "session_secret", "test-session-secret-0123456789abcdef")
    monkeypatch.setattr(settings, "rate_limit_max_attempts", 3)
    rate_limiter._attempts.clear()
    ssh_pool._entries.clear()

    asyncio.run(init_db())
    with TestClient(
        app,
        headers={"X-LabOps-CSRF": "1", "Origin": "http://testserver"},
    ) as test_client:
        yield test_client
    ssh_pool._entries.clear()
