"""Unit tests for Docker Compose stack discovery, streaming actions, and Open UI labels."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.routers.docker_ops import (
    _MARKER_COMPOSE_LS,
    _MARKER_PS,
    build_compose_action_command,
    build_compose_stacks,
    parse_docker_labels,
    parse_docker_ps_json,
    sanitize_ui_url,
)


def _login(client: TestClient) -> None:
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200


def test_parse_docker_labels_and_ui_url_sanitization() -> None:
    """Verify comma-separated labels (including multi-file config_files) and URL XSS guard."""
    raw = (
        "com.docker.compose.project=homelab,"
        "com.docker.compose.project.config_files=/srv/a.yml,/srv/b.yml,"
        "com.docker.compose.project.working_dir=/srv,"
        "homepage.href=https://labops.example/dashboard"
    )
    labels = parse_docker_labels(raw)
    assert labels["com.docker.compose.project"] == "homelab"
    assert labels["com.docker.compose.project.config_files"] == "/srv/a.yml,/srv/b.yml"
    assert labels["homepage.href"] == "https://labops.example/dashboard"

    assert sanitize_ui_url("https://labops.example") == "https://labops.example"
    assert sanitize_ui_url("http://10.0.0.10:3000/app") == "http://10.0.0.10:3000/app"
    assert sanitize_ui_url("javascript:alert(1)") == ""
    assert sanitize_ui_url("data:text/html,<h1>hi</h1>") == ""
    assert sanitize_ui_url("/relative/path") == ""


def test_parse_docker_ps_and_build_compose_stacks() -> None:
    """Verify Compose metadata extraction, labops.url precedence, and stack aggregation."""
    ps_raw = "\n".join(
        [
            json.dumps(
                {
                    "ID": "aaa",
                    "Names": "web",
                    "Image": "nginx:alpine",
                    "Status": "Up 1h",
                    "State": "running",
                    "Ports": "80/tcp",
                    "Labels": (
                        "com.docker.compose.project=site,"
                        "com.docker.compose.project.config_files=/opt/site/docker-compose.yml,"
                        "com.docker.compose.project.working_dir=/opt/site,"
                        "homepage.href=https://home.example,"
                        "labops.url=https://labops.example"
                    ),
                }
            ),
            json.dumps(
                {
                    "ID": "bbb",
                    "Names": "worker",
                    "Image": "python:3.12",
                    "Status": "Exited (0)",
                    "State": "exited",
                    "Ports": "",
                    "Labels": (
                        "com.docker.compose.project=site,"
                        "com.docker.compose.project.config_files=/opt/site/docker-compose.yml,"
                        "homepage.href=javascript:evil()"
                    ),
                }
            ),
        ]
    )
    containers = parse_docker_ps_json(ps_raw)
    assert len(containers) == 2
    assert containers[0].ui_url == "https://labops.example"
    assert containers[1].ui_url == ""

    compose_ls = json.dumps(
        [
            {
                "Name": "site",
                "Status": "running(1), exited(1)",
                "ConfigFiles": "/opt/site/docker-compose.yml",
            },
            {
                "Name": "stopped-stack",
                "Status": "exited(2)",
                "ConfigFiles": "/opt/stopped/compose.yaml",
            },
        ]
    )
    stacks = build_compose_stacks(containers, compose_ls)
    assert [s.project for s in stacks] == ["site", "stopped-stack"]
    assert stacks[0].services_running == 1
    assert stacks[0].services_total == 2
    assert stacks[0].containers == ["web", "worker"]
    assert stacks[1].working_dir == "/opt/stopped"


def test_compose_endpoints_streaming_and_validation(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify /stacks listing, streaming compose action, path validation, and audit."""
    _login(client)
    hid = client.post(
        "/api/hosts",
        json={
            "name": "docker",
            "hostname": "10.0.0.41",
            "port": 22,
            "username": "user",
            "has_docker": True,
            "auto_probe": False,
        },
    ).json()["id"]

    stdout = (
        f"{_MARKER_PS}\n"
        + json.dumps(
            {
                "ID": "c1",
                "Names": "caddy",
                "Image": "caddy:2",
                "Status": "Up 3h",
                "State": "running",
                "Ports": "",
                "Labels": (
                    "com.docker.compose.project=caddy,"
                    "com.docker.compose.project.config_files=/srv/caddy/docker-compose.yml,"
                    "com.docker.compose.project.working_dir=/srv/caddy"
                ),
            }
        )
        + f"\n{_MARKER_COMPOSE_LS}\n[]\n"
    )

    chunks = [b"Pulling caddy...\n", b"Container caddy Started\n", b""]
    mock_stdout = MagicMock()
    mock_stdout.read = AsyncMock(side_effect=chunks)
    mock_proc = MagicMock()
    mock_proc.stdout = mock_stdout
    mock_proc.exit_status = 0
    mock_proc.wait_closed = AsyncMock(return_value=None)
    mock_proc.close = MagicMock()

    conn = MagicMock()
    conn.is_closed.return_value = False
    conn.run = AsyncMock(return_value=SimpleNamespace(exit_status=0, stdout=stdout, stderr=""))
    conn.create_process = AsyncMock(return_value=mock_proc)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    stacks_res = client.get(f"/api/docker/{hid}/stacks")
    assert stacks_res.status_code == 200
    stacks = stacks_res.json()
    assert len(stacks) == 1
    assert stacks[0]["project"] == "caddy"
    assert stacks[0]["config_files"] == ["/srv/caddy/docker-compose.yml"]

    # Reject non-YAML compose file path
    bad_file = client.post(
        f"/api/docker/{hid}/stacks/action",
        json={"project": "caddy", "config_file": "/etc/passwd", "action": "pull_up"},
    )
    assert bad_file.status_code == 400

    # Valid streaming pull_up
    act_res = client.post(
        f"/api/docker/{hid}/stacks/action",
        json={
            "project": "caddy",
            "config_file": "/srv/caddy/docker-compose.yml",
            "action": "pull_up",
        },
    )
    assert act_res.status_code == 200
    assert "Pulling caddy..." in act_res.text
    assert "[LabOps] Done (exit 0)" in act_res.text

    expected_cmd = build_compose_action_command(
        "caddy", "/srv/caddy/docker-compose.yml", "pull_up"
    )
    assert conn.create_process.call_args.args[0] == f"{expected_cmd} 2>&1"

    multi_cmd = build_compose_action_command(
        "site", ["/srv/compose.yml", "/srv/compose.override.yml"], "up"
    )
    assert "-f /srv/compose.yml -f /srv/compose.override.yml up -d" in multi_cmd

    audit_entries = client.get("/api/audit").json()
    assert any(e["action"] == "docker.compose.pull_up" for e in audit_entries)
