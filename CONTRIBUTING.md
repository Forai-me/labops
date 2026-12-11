# Contributing to LabOps

Thank you for your interest in contributing to **LabOps**!

## Development Setup

### Backend (Python 3.11+, FastAPI)

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e "backend[dev]"

cd backend
ruff check .
pytest -q
```

### Frontend (Node 22+, React, TypeScript, Vite)

```bash
cd frontend
npm ci
npm run build
```

### Docker Build Check

```bash
docker build -f deploy/Dockerfile -t labops:dev .
```

## Guidelines

- **Code & UI language:** Keep code, comments, logs, HTTP errors, tests, and UI strings in **English**.
- **Privacy & security:** Never commit `.env` files, personal IPs/domains, SSH keys, or database files. Follow the existing CSRF, TOFU `known_hosts`, and honest SFTP permission invariants.
- **Testing:** Add mock-based unit tests (`pytest`) for backend changes and keep `ruff check .`, `pytest`, and `npm run build` green before opening a Pull Request.
- **Pull Requests:** Open feature branches from `main` (`feat/...`, `fix/...`, `docs/...`) with a concise summary of what changed and how it was verified.
