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
- Automatic web search in General mode for questions and live facts when Tavily is configured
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

- General mode runs web search automatically when Tavily is configured for questions, info requests, and live-fact topics; plain statements and greetings skip search.
- Coding mode keeps a manual search toggle that defaults to on, while live date and president questions are verified even if the toggle is off.
- Current date and U.S. president answers come from the server UTC clock and official live sources; missing evidence reports that verification is unavailable instead of guessing.
- The full test suite covers unit, API, archive, admin, and headless-browser behavior (57 tests).

## What's New in v2.1.1

- Bumped to version 2.1.1
- Greeting-only messages (`yo`, `hi`, `hello`, `hey`, `sup`, `good morning`, `what's up`, etc.) no longer trigger web search in General mode or with the Coding search toggle on
- General-mode statements skip web search even when search is configured or the per-chat flag is on; questions, info requests, and live-fact queries still search
- Coding-mode statements that merely mention live words (such as `time`, `today`, or `president`) no longer trigger search when the manual toggle is off; real date and president questions still verify
- Faster token streaming: live previews skip repeated syntax highlighting and coalesce DOM updates, background auto-memory extraction waits until generation is idle, and Ollama keeps the model loaded between turns
- Added search-gating, greeting, statement, and streaming regression tests (57 tests total)

## What's New in v2.0.1

- Bumped to version 2.0.1
- Added a complete `godcoder` model installation tutorial and shipped the model definition in [`ollama/Modelfile`](ollama/Modelfile)

## Requirements

- Linux
- Node.js 24+
- Ollama
- Optional: Tailscale
- Optional: Tavily API key

## Install the godcoder Model

godcoder runs locally with [Ollama](https://ollama.com). The full model definition is included in this repository at [`ollama/Modelfile`](ollama/Modelfile).

```bash
# 1. Install Ollama (skip if already installed)
curl -fsSL https://ollama.com/install.sh | sh

# 2. Put the godcoder model file (godcoder-Q4_K_M.gguf) next to Modelfile
cd ollama

# 3. Create the godcoder model
ollama create godcoder -f Modelfile

# 4. Verify
ollama run godcoder "hello"
```

The Modelfile configures the godcoder system prompt, ChatML template, and generation settings (`temperature 0.2`, `top_p 0.9`, `top_k 40`, `repeat_penalty 1.1`, `num_ctx 16384`).

The app uses the model name `godcoder` by default. Set this in your `.env` (never commit `.env`):

```bash
OLLAMA_MODEL=godcoder
OLLAMA_URL=http://127.0.0.1:11434
```

`OLLAMA_MODEL_GENERAL` and `OLLAMA_MODEL_CODING` default to `OLLAMA_MODEL`, so both Coding and General mode use `godcoder` unless you override them.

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
