"""Tests for Raspberry Pi 5 GPIO pinout, pinctrl parser, notes persistence, and live state."""

import sqlite3
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.gpio_service import RPI5_HEADER_PINS, parse_pinctrl_output


def _login(client: TestClient) -> None:
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200


def test_rpi5_40_pin_definition() -> None:
    """Verify all 40 physical header pins are defined sequentially."""
    assert len(RPI5_HEADER_PINS) == 40
    assert [p.pin for p in RPI5_HEADER_PINS] == list(range(1, 41))


def test_parse_pinctrl_output() -> None:
    """Verify Raspberry Pi 5 `pinctrl get` output parsing."""
    sample = "\n".join(
        [
            " 2: a0    pu | hi // GPIO2 = SDA1",
            " 3: a0    pu | hi // GPIO3 = SCL1",
            "17: ip    pd | lo // GPIO17 = input",
            "18: op    -- | hi // GPIO18 = output",
        ]
    )
    parsed = parse_pinctrl_output(sample)
    assert parsed[2]["mode"] == "a0"
    assert parsed[2]["level"] == "hi"
    assert parsed[17]["mode"] == "ip"
    assert parsed[17]["level"] == "lo"
    assert parsed[18]["mode"] == "op"


def test_gpio_notes_crud_and_host_isolation(client: TestClient) -> None:
    """Verify host-scoped GPIO notes CRUD, isolation across hosts, and cascade on delete."""
    _login(client)

    h1 = client.post(
        "/api/hosts",
        json={
            "name": "sbc-1",
            "hostname": "10.0.0.10",
            "port": 22,
            "username": "user",
            "has_gpio": True,
        },
    ).json()["id"]
    h2 = client.post(
        "/api/hosts",
        json={
            "name": "sbc-2",
            "hostname": "10.0.0.11",
            "port": 22,
            "username": "user",
            "has_gpio": True,
        },
    ).json()["id"]

    assert client.get("/api/gpio/99999/pins").status_code == 404

    pins = client.get(f"/api/gpio/{h1}/pins").json()
    assert len(pins) == 40

    upd = client.put(
        f"/api/gpio/{h1}/pins/3",
        json={"label": "I2C Sensor", "note": "BME280 SDA on sbc-1"},
    )
    assert upd.status_code == 200
    assert upd.json()["label"] == "I2C Sensor"

    con = sqlite3.connect(settings.db_path)
    updated_at = con.execute(
        "SELECT updated_at FROM gpio_notes WHERE host_id = ? AND pin_number = 3",
        (h1,),
    ).fetchone()[0]
    con.close()
    assert updated_at.endswith("Z")

    # Host 1 sees its note; Host 2 remains clean
    pins_h1 = client.get(f"/api/gpio/{h1}/pins").json()
    pins_h2 = client.get(f"/api/gpio/{h2}/pins").json()
    assert next(p for p in pins_h1 if p["pin"] == 3)["note"] == "BME280 SDA on sbc-1"
    assert next(p for p in pins_h2 if p["pin"] == 3)["note"] == ""

    bad = client.put(f"/api/gpio/{h1}/pins/41", json={"label": "bad", "note": ""})
    assert bad.status_code == 400

    # Deleting host 1 cascades its gpio_notes
    assert client.delete(f"/api/hosts/{h1}").status_code == 200
    con = sqlite3.connect(settings.db_path)
    remaining = con.execute("SELECT COUNT(*) FROM gpio_notes WHERE host_id = ?", (h1,)).fetchone()[
        0
    ]
    con.close()
    assert remaining == 0


def test_live_gpio_uses_pool_and_returns_404_on_missing_host(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Live GPIO returns 404 for unknown host and parses pinctrl over pooled SSH."""
    _login(client)
    assert client.get("/api/gpio/live/99999").status_code == 404

    hid = client.post(
        "/api/hosts",
        json={"name": "pi5", "hostname": "10.0.0.10", "port": 22, "username": "user"},
    ).json()["id"]

    conn = MagicMock()
    conn.is_closed.return_value = False
    conn.run = AsyncMock(
        return_value=SimpleNamespace(
            exit_status=0,
            stdout=" 2: a0    pu | hi // GPIO2 = SDA1\n",
            stderr="",
        )
    )
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    res = client.get(f"/api/gpio/live/{hid}")
    assert res.status_code == 200
    assert res.json()["available"] is True
    assert res.json()["states"]["2"]["mode"] == "a0"
    conn.close.assert_not_called()
