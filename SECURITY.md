# Security Policy

## Supported Versions

LabOps is currently in **Public Beta (`v0.4.x`)**. Security fixes are applied to the latest `main` release.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues.**

Instead, please use GitHub's private **Security Advisories** feature (*Security → Advisories → Report a vulnerability*) on this repository, or contact the maintainer privately.

Please include:
- A clear description of the vulnerability and impact.
- Steps to reproduce (or a minimal proof-of-concept).
- Affected version / commit hash.

## Security Model Summary

LabOps is designed for **self-hosted LAN / VPN homelab access** behind HTTPS (e.g., Caddy with `tls internal` or WireGuard/Tailscale):
- **Authentication:** Argon2 password hashing, signed `HttpOnly` cookie sessions bound to `jti` + password hash version, server-side revocation, bounded login & 2FA rate limiting, and optional TOTP 2FA.
- **CSRF / CSWSH:** Strict `Origin` validation and mandatory `X-LabOps-CSRF` header on mutating `/api/*` endpoints and WebSocket handshakes.
- **SSH / SFTP:** Strict TOFU host-key pinning (`/data/ssh/known_hosts`) and honest OS file permissions (no `sudo` bypass in SFTP; protected system path guards with `realpath` symlink checks).
- **Container hardening:** Non-root container user, `cap_drop: [ALL]`, `no-new-privileges:true`, loopback bind (`127.0.0.1:8000`) by default.
