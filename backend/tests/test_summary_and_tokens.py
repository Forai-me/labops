"""Unit tests for Homepage /api/summary endpoint and read-only Bearer API tokens."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.routers.summary import clear_summary_cache


def _login(client: TestClient) -> None:
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200


def test_api_token_crud_and_scope_isolation(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Bearer token must access /api/summary only and be rejected on admin endpoints."""
    clear_summary_cache()
    _login(client)

    # Create a host with Docker enabled
    client.post(
        "/api/hosts",
        json={
            "name": "node-1",
            "hostname": "10.0.0.10",
            "port": 22,
            "username": "user",
            "has_docker": True,
            "auto_probe": False,
        },
    )

    # Create a read-only summary token
    create_res = client.post("/api/tokens", json={"name": "Homepage Widget"})
    assert create_res.status_code == 201
    created = create_res.json()
    raw_token = created["token"]
    token_id = created["id"]
    assert raw_token.startswith("lo_sum_")
    assert created["scope"] == "summary:read"

    # Listing tokens never exposes plaintext token or hash
    list_res = client.get("/api/tokens")
    assert list_res.status_code == 200
    items = list_res.json()
    assert len(items) == 1
    assert "token" not in items[0]
    assert "token_hash" not in items[0]

    # Log out cookie session to verify Bearer token works standalone (without cookies/2FA)
    assert client.post("/api/auth/logout").status_code == 200

    # Mock SSH health + docker state output
    health_stdout = (
        "UPTIME=7200\n"
        "LOAD=0.42,0.35,0.28\n"
        "CORES=4\n"
        "MEM=8000,2000\n"
        "DISK=100,25,25%\n"
        "TEMP=48500\n"
    )
    docker_stdout = "running\nrunning\nexited\n"
    conn = MagicMock()
    conn.is_closed.return_value = False
    conn.run = AsyncMock(
        side_effect=[
            SimpleNamespace(exit_status=0, stdout=health_stdout, stderr=""),
            SimpleNamespace(exit_status=0, stdout=docker_stdout, stderr=""),
        ]
    )
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    # Bearer token works on GET /api/summary
    summary_res = client.get(
        "/api/summary", headers={"Authorization": f"Bearer {raw_token}"}
    )
    assert summary_res.status_code == 200
    data = summary_res.json()
    assert data["hosts_total"] == 1
    assert data["hosts_online"] == 1
    assert data["hosts_offline"] == 0
    assert data["containers_total"] == 3
    assert data["containers_running"] == 2
    assert data["containers_stopped"] == 1
    assert data["max_temp_c"] == 48.5
    assert data["hosts"][0]["mem_pct"] == 25

    # Second call hits 15s TTL cache (no extra SSH calls even if ?fresh=1 with Bearer)
    cached_res = client.get(
        "/api/summary?fresh=1", headers={"Authorization": f"Bearer {raw_token}"}
    )
    assert cached_res.status_code == 200
    assert conn.run.call_count == 2

    # Bearer token MUST NOT grant access to admin endpoints
    for forbidden_path in ("/api/hosts", "/api/tokens", "/api/audit"):
        r = client.get(forbidden_path, headers={"Authorization": f"Bearer {raw_token}"})
        assert r.status_code == 401

    # Re-login as admin: verify last_used_at was populated and revoke works
    _login(client)
    listed_after = client.get("/api/tokens").json()
    assert listed_after[0]["last_used_at"] is not None
    assert listed_after[0]["last_used_at"].endswith("Z")

    del_res = client.delete(f"/api/tokens/{token_id}")
    assert del_res.status_code == 200

    # Revoked token is rejected
    assert client.post("/api/auth/logout").status_code == 200
    revoked_res = client.get(
        "/api/summary", headers={"Authorization": f"Bearer {raw_token}"}
    )
    assert revoked_res.status_code == 401


def test_invalid_bearer_token_rate_limited(client: TestClient) -> None:
    """Repeated invalid Bearer token attempts trigger 429 rate limiting."""
    clear_summary_cache()
    for _ in range(3):
        r = client.get("/api/summary", headers={"Authorization": "Bearer lo_sum_wrong"})
        assert r.status_code == 401
    limited = client.get("/api/summary", headers={"Authorization": "Bearer lo_sum_wrong"})
    assert limited.status_code == 429
