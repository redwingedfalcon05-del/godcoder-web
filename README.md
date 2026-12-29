# godcoder Web v2

<p align="center">
  <strong>Private, self-hosted chat for Coding and General assistance</strong>
</p>

<p align="center">
  <a href="https://github.com/redwingedfalcon05-del/godcoder-opencode"><img alt="OpenCode companion" src="https://img.shields.io/badge/Companion-godcoder_opencode-7aa7ff?style=for-the-badge"></a>
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-24+-78e5c1?style=for-the-badge">
  <img alt="Ollama" src="https://img.shields.io/badge/Ollama-local-111827?style=for-the-badge">
  <img alt="version" src="https://img.shields.io/badge/version-2.1.1-ff6b6b?style=for-the-badge">
  <img alt="License" src="https://img.shields.io/badge/License-MIT-ef6f6c?style=for-the-badge">
</p>

> **Companion repository:** [godcoder-opencode](https://github.com/redwingedfalcon05-del/godcoder-opencode)  
> **Models (pick your VRAM):** [🪶 0.5B](https://github.com/redwingedfalcon05-del/godcoder-model-0.5b) · [🚀 1.5B](https://github.com/redwingedfalcon05-del/godcoder-model-1.5b) · [⚡ 3B](https://github.com/redwingedfalcon05-del/godcoder-model-3b) · [💪 7B](https://github.com/redwingedfalcon05-del/godcoder-model-7b) · [🧠 14B](https://github.com/redwingedfalcon05-del/godcoder-model-14b) · [🔭 32B](https://github.com/redwingedfalcon05-del/godcoder-model-32b)  
> **Discord:** [Join the godcoder community](https://discord.gg/Ntjs9MXvHZ)

---

## Overview

godcoder Web is a private, tailnet-friendly chat application built for local AI use. It runs entirely on your machine or tailnet, binds only to loopback interfaces (`127.0.0.1`), and keeps your accounts, settings, memories, chats, and credentials on the server — never in the cloud.

Two chat modes share the same local `godcoder` Ollama model:

- **Coding mode** — software-engineering focused, with a manual web-search toggle that defaults on.
- **General mode** — non-coding assistant, with automatic web search for questions and live facts; plain statements and greetings skip search entirely.

---

## ✨ Features

| Area | What you get |
|------|--------------|
| 💬 **Dual modes** | Coding and General mode per chat, each with its own system prompt and identity. |
| 🔍 **Smart web search** | General auto-searches questions/live facts; greetings and statements skip search. Coding keeps a manual toggle. Live date/president questions always verify. |
| ⚡ **Fast streaming** | Token streaming with coalesced live rendering, model `keep_alive`, and deferred background memory extraction. |
| 🧠 **Memories** | Auto-extracted and user-saved facts that shape future replies, with suggestion approval. |
| 🔐 **Security first** | Argon2id password hashing, CSRF protection, login rate limits, per-device login protection, per-user chat queue limits. |
| 📦 **Sandboxed archives** | Bounded archive extraction (size, file count, depth, timeout, no symlinks/traversal). |
| 🖼️ **Image analysis** | Image attachment analysis support. |
| 📊 **Admin panel** | Local admin dashboard on `127.0.0.1:8442` (basic auth). |
| 🌐 **Tailnet routing** | Optional Tailscale Serve exposure on your tailnet. |
| 🧪 **Well tested** | Unit, API, archive, admin, and headless-browser tests (57 total). |

---

## 🚀 Quick Start

```bash
# 1. Clone the repo
git clone https://github.com/redwingedfalcon05-del/godcoder-web.git
cd godcoder-web

# 2. Configure (never commit .env)
cp .env.example .env
chmod 600 .env
# Edit .env: set SESSION_SECRET (32+ chars), optionally TAVILY_API_KEY and TAILSCALE_FQDN

# 3. Install deps and run tests
npm install
npm test

# 4. Start the app
./start.sh
```

Open http://127.0.0.1:8444 in your browser. The admin panel is at http://127.0.0.1:8442.

### Start everything (web + Tailscale Serve)

```bash
./start-all.sh
```

Stops:
```bash
./stop.sh
```

---

## 🦙 Install the godcoder Model

godcoder runs locally with [Ollama](https://ollama.com) and is built straight from the public registry — **no manual model-file download required**. The definition lives in [`ollama/Modelfile`](ollama/Modelfile).

```bash
# 1. Install Ollama (skip if already installed)
curl -fsSL https://ollama.com/install.sh | sh

# 2. Build the godcoder model (pulls the qwen2.5 base + applies the godcoder identity)
ollama create godcoder -f ollama/Modelfile

# 3. Verify
ollama run godcoder "hello"
```

### Pick the tier that fits your VRAM

godcoder ships in **six sizes** so it runs on anything from a laptop CPU up to a 32 GB card. Every tier is also **published on Ollama**, so you can pull it in one command, or build it from its own repository:

| Tier | Base | VRAM | Published / Repository |
|------|------|------|------------------------|
| 🪶 0.5B | `qwen2.5:0.5b` | CPU / 2 GB+ | `ollama run redwingedfalcon05-del/godcoder-0.5b` · [repo](https://github.com/redwingedfalcon05-del/godcoder-model-0.5b) |
| 🚀 1.5B | `qwen2.5:1.5b` | 4 GB+ | `ollama run redwingedfalcon05-del/godcoder-1.5b` · [repo](https://github.com/redwingedfalcon05-del/godcoder-model-1.5b) |
| ⚡ 3B | `qwen2.5:3b` | 6 GB+ | `ollama run redwingedfalcon05-del/godcoder-3b` · [repo](https://github.com/redwingedfalcon05-del/godcoder-model-3b) |
| 💪 7B | `qwen2.5:7b` | 8 GB+ (great up to 32 GB) | `ollama run redwingedfalcon05-del/godcoder-7b` · [repo](https://github.com/redwingedfalcon05-del/godcoder-model-7b) |
| 🧠 14B | `qwen2.5:14b` | 16 GB | `ollama run redwingedfalcon05-del/godcoder-14b` · [repo](https://github.com/redwingedfalcon05-del/godcoder-model-14b) |
| 🔭 32B | `qwen2.5:32b` | 24 GB+ | `ollama run redwingedfalcon05-del/godcoder-32b` · [repo](https://github.com/redwingedfalcon05-del/godcoder-model-32b) |

```bash
# Example: build the 7B tier (8 GB+ cards) and use it as `godcoder`
ollama pull qwen2.5:7b
ollama create godcoder -f ollama/Modelfile   # Modelfile is FROM qwen2.5:7b
```

The Modelfile applies the godcoder identity + behavior prompt and generation settings (`temperature 0.2`, `top_p 0.9`, `top_k 40`, `repeat_penalty 1.1`, `num_ctx 16384`) on top of the qwen2.5 base.

The app uses the model name `godcoder` by default. Both Coding and General mode use `godcoder` unless you override `OLLAMA_MODEL_GENERAL` / `OLLAMA_MODEL_CODING` in `.env`. To use a different tier, build it under any name and point the app at it.

```bash
OLLAMA_MODEL=godcoder
OLLAMA_URL=http://127.0.0.1:11434
```

---

## ⚙️ Configuration

Copy `.env.example` to `.env` (mode `0600`) and fill in the values:

```bash
# Bind is always 127.0.0.1
APP_PORT=8444
ADMIN_PORT=8442

# Required: at least 32 characters (openssl rand -hex 32)
SESSION_SECRET=replace-with-a-long-random-secret-at-least-32-chars

# Optional: enables server-side Tavily web search (never commit or log this)
TAVILY_API_KEY=

# Optional (defaults shown)
OLLAMA_URL=http://127.0.0.1:11434
OLLAMA_MODEL=godcoder
NUM_CTX=32768
DEFAULT_CHAT_MODE=coding          # coding | general
LOCK_LOGIN_TO_DEVICE=false
LOGIN_MAX_FAILURES=5
LOGIN_LOCK_MINUTES=10
CHAT_RATE_LIMIT_MAX=6
CHAT_RATE_LIMIT_WINDOW_SECONDS=60
TAILSCALE_FQDN=your-machine.your-tailnet.ts.net
TAILSCALE_SERVE_PORT=8443
```

> **Never commit or print `.env`.** It contains secrets and is git-ignored.

---

## 🏗️ Architecture

```
┌─────────────┐      HTTP (127.0.0.1)      ┌──────────────────┐
│  Browser    │ ◄─────────────────────────► │  godcoder Web    │
│  (frontend) │                             │  (Node.js)       │
└─────────────┘                             └─────────┬────────┘
                                                      │ HTTP
                                                      ▼
                                              ┌─────────────────┐
                                              │   Ollama        │
                                              │  (godcoder)     │
                                              │  127.0.0.1:11434│
                                              └─────────────────┘
                                                      │
                                              (optional Tavily)
                                                      ▼
                                              ┌─────────────────┐
                                              │  Tavily search  │
                                              │   (server-side) │
                                              └─────────────────┘
```

- **Frontend:** vanilla JS, marked + highlight.js + DOMPurify for safe markdown rendering.
- **Backend:** Node.js `http` server, SQLite database, Argon2id auth, SSE streaming.
- **AI:** Local Ollama `godcoder` model; optional server-side Tavily web search.
- **Tailnet (optional):** Tailscale Serve exposes the app on your tailnet only.

---

## 📖 What's New in v2.1.1

- Greeting-only messages (`yo`, `hi`, `hello`, `hey`, `sup`, `good morning`, `what's up`, etc.) no longer trigger web search in General mode or with the Coding search toggle on.
- General-mode statements skip web search even when search is configured or the per-chat flag is on; questions, info requests, and live-fact queries still search.
- Coding-mode statements that merely mention live words (`time`, `today`, `president`) no longer trigger search when the manual toggle is off; real date and president questions still verify.
- Faster token streaming: live previews skip repeated syntax highlighting and coalesce DOM updates, background auto-memory extraction waits until generation is idle, and Ollama keeps the model loaded between turns (`keep_alive: 30m`).
- Added search-gating, greeting, statement, and streaming regression tests (57 tests total).

### v2.0.1

- Complete `godcoder` model installation tutorial and `ollama/Modelfile`.

---

## 🧪 Development

```bash
# Syntax check
npm run check

# Full test suite (unit, API, archive, admin, headless browser)
npm test

# Start dev server
./start-all.sh
```

---

## 🔒 Security

- `.env`, SQLite databases, backups, session secrets, and API keys must never be published or committed.
- The app binds to `127.0.0.1` by default and is intended for private tailnet use.
- Do not expose publicly unless additional hardening is reviewed.
- Admin panel requires basic auth and listens on `127.0.0.1:8442`.

---

## 🤝 Contributing

1. Fork the repo
2. Create a feature branch (`git checkout -b feature/your-feature`)
3. Make your changes and run `npm run check` + `npm test`
4. Commit and push (`git push origin feature/your-feature`)
5. Open a Pull Request

Please keep `.env` and secrets out of commits, and match the existing code style.

---

## 📄 License

License terms pending — see [LICENSE](LICENSE).

---

<p align="center">
  Built with ❤️ for private, local AI chat. <br>
  <a href="https://github.com/redwingedfalcon05-del/godcoder-opencode">godcoder-opencode companion</a> •
  <a href="https://github.com/redwingedfalcon05-del/godcoder-model-0.5b">0.5B</a> •
  <a href="https://github.com/redwingedfalcon05-del/godcoder-model-1.5b">1.5B</a> •
  <a href="https://github.com/redwingedfalcon05-del/godcoder-model-3b">3B</a> •
  <a href="https://github.com/redwingedfalcon05-del/godcoder-model-7b">7B</a> •
  <a href="https://github.com/redwingedfalcon05-del/godcoder-model-14b">14B</a> •
  <a href="https://github.com/redwingedfalcon05-del/godcoder-model-32b">32B</a> •
  <a href="https://discord.gg/Ntjs9MXvHZ">Discord</a>
</p>
