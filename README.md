# godcoder Web v2

<p align="center">
  <strong>Private, self-hosted chat for Coding and General assistance</strong>
</p>

<p align="center">
  <a href="https://github.com/redwingedfalcon05-del/godcoder-opencode"><img alt="OpenCode companion" src="https://img.shields.io/badge/Companion-godcoder_opencode-7aa7ff?style=for-the-badge"></a>
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-24+-78e5c1?style=for-the-badge">
  <img alt="Ollama" src="https://img.shields.io/badge/Ollama-local-111827?style=for-the-badge">
  <img alt="License" src="https://img.shields.io/badge/License-TBD-ef6f6c?style=for-the-badge">
</p>

> **Companion repository:** [godcoder-opencode](https://github.com/redwingedfalcon05-del/godcoder-opencode)  
> **Discord:** [Join the godcoder community](https://discord.gg/DBk585Hcry)

## Overview

godcoder Web is a private, tailnet-friendly chat application designed for local AI use. It keeps accounts, settings, memories, chats, and credentials on the server and binds only to loopback interfaces.

## Highlights

- Coding and General mode per chat
- Automatic web search in General mode when Tavily is configured
- Coding mode search toggle defaults on, and live date/president checks always verify
- Verified live answers with real source citations, or explicit unavailability
- HTML5 and Java coding instructions
- 32K default context window
- Streaming chat responses
- Argon2id password hashing
- CSRF protection and login rate limits
- Per-device login protection
- Per-user chat isolation and queue limits
- Server-side Tavily web search
- Image attachment analysis support
- Sandboxed archive extraction limits
- Modern admin dashboard
- Tailscale tailnet-only routing
- Markdown rendering and syntax highlighting

## What's New in v2

- General mode runs web search automatically for every message when `TAVILY_API_KEY` is configured; its search indicator is locked on.
- Coding mode keeps a manual search toggle that defaults to on, while live date and president questions are verified even if the toggle is off.
- Current date and U.S. president answers come from the server UTC clock and official live sources; missing evidence reports that verification is unavailable instead of guessing.
- The full test suite covers unit, API, archive, admin, and headless-browser behavior (47 tests).

## What's New in v2.0.1

- Bumped to version 2.0.1
- Added Ollama model installation instructions (pull `qwen2.5:7b` for General, `qwen2.5-coder:7b` for Coding)
- Per-mode model config via `OLLAMA_MODEL_GENERAL` and `OLLAMA_MODEL_CODING`

## Requirements

- Linux
- Node.js 24+
- Ollama
- Optional: Tailscale
- Optional: Tavily API key

## Install the Ollama Model

The app needs a local Ollama model to generate answers. Install Ollama, then pull the models used by Coding and General mode:

```bash
# Install Ollama (if not already installed)
curl -fsSL https://ollama.com/install.sh | sh

# Pull the models (General uses qwen2.5:7b, Coding uses qwen2.5-coder:7b)
ollama pull qwen2.5:7b
ollama pull qwen2.5-coder:7b
```

The app keeps the model name `godcoder` by default. To use the 7B models above, set these in your `.env` (never commit `.env`):

```bash
OLLAMA_MODEL_GENERAL=qwen2.5:7b
OLLAMA_MODEL_CODING=qwen2.5-coder:7b
```

If you prefer to keep the single `godcoder` model name, create an Ollama model from one of the pulled blobs:

```bash
ollama create godcoder -f Modelfile
```

where `Modelfile` contains `FROM qwen2.5-coder:7b` (or your preferred base). Then leave `OLLAMA_MODEL=godcoder` in `.env`.


## Quick Start

```bash
cp .env.example .env
chmod 600 .env
npm install
npm test
./start.sh
```

Set strong values in `.env`, but never commit or print them:

```bash
APP_PORT=8444
ADMIN_PORT=8442
SESSION_SECRET=replace-with-a-long-random-secret-at-least-32-chars
NUM_CTX=32768
OLLAMA_MODEL=godcoder
OLLAMA_URL=http://127.0.0.1:11434
```

## Archive Safety

Archive extraction is deliberately bounded:

- 1 GB compressed upload maximum
- 5 GiB extracted-output maximum
- 100,000 file maximum
- 1 GiB maximum per file
- 32-directory depth maximum
- 10-minute extraction timeout
- No symbolic links or special files
- Traversal paths rejected
- Output extracted in a sandboxed temporary directory
- Partial output cleaned after success or failure

## Admin Panel

The admin panel listens only on `127.0.0.1:8442` by default. Credentials are configured separately and must not be committed.

## Development

```bash
npm run check
npm test
./start-all.sh
```

## Security

Do not publish `.env`, SQLite databases, backups, session secrets, API keys, or model credentials. The application is intended for private tailnet use and must not be exposed publicly unless additional hardening is reviewed.

## Open Source

This repository is open source. See the companion [godcoder-opencode](https://github.com/redwingedfalcon05-del/godcoder-opencode) repository for the OpenCode coding environment.
