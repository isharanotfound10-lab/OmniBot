# OmniBot

A modular WhatsApp bot built with Baileys, with search/download plugins, QR and pairing authentication, reconnect handling, command parsing, permissions, rate limiting, and progress updates.

> **Important:** Baileys is an unofficial WhatsApp Web integration. Use responsibly. Unofficial automation may violate WhatsApp's terms or result in account restrictions. This project does not bypass WhatsApp protections.

## GitHub Actions setup

The WhatsApp workflow is designed for GitHub-hosted runners.

1. Open the repository's **Settings → Secrets and variables → Actions**.
2. Add these repository secrets:
   - `BOT_NUMBER`: the bot's WhatsApp number in international format, including country code.
   - `SESSION_ENCRYPTION_KEY`: a random secret of at least 32 characters. Generate one locally with `openssl rand -hex 32`. Never commit or share it.
   - `OWNER_NUMBER` is optional. If omitted, the bot number is treated as the owner.
3. Run **Actions → OmniBot WhatsApp → Run workflow**.
4. On the first run, enter the pairing code shown in the Actions log in WhatsApp → Linked devices → Link with phone number.

### Persistent WhatsApp login

After the bot stops at its scheduled runner checkpoint, the workflow encrypts the Baileys `auth_info/` directory using AES-256-GCM and uploads only the encrypted archive as a GitHub Actions artifact. On the next run, it downloads and decrypts the latest saved artifact automatically.

- The session encryption key stays in GitHub Actions Secrets.
- The plain `auth_info/` directory is ignored by Git and is never committed.
- Keep `SESSION_ENCRYPTION_KEY` unchanged. If you lose or replace it, the old session cannot be decrypted and you will need to pair again.
- Session artifacts are retained for 90 days. Run the workflow again before the saved artifact expires.

### GitHub-hosted runner limit

GitHub-hosted jobs cannot run forever; the platform's maximum job duration is six hours. OmniBot now runs for about **5 hours 50 minutes**, then shuts down cleanly and saves the encrypted session before the runner limit. Start the workflow again to continue. You should not need to link WhatsApp again.

This is not 24/7 hosting: the bot is offline between workflow runs. Continuous operation requires an always-on host or a self-hosted runner.

## Local setup

Requirements:
- Node.js 20.11+
- Python 3.12+
- A WhatsApp account with Linked Devices available

Install dependencies and configure `.env` or `settings.txt`, then run:

```bash
npm install
python -m pip install -r requirements-download.txt
npm start
```

For local first-time authentication, set `AUTH_METHOD=qr`, `pairing`, or `both`. Pairing requires `BOT_NUMBER` or `PAIRING_PHONE_NUMBER` in international format.

## Commands

- `.help` / `.menu` — categorized command list
- `.ping` — response check
- `.runtime` — process uptime
- `.plugins` — owner-only plugin list

Download and search commands are discovered automatically from `src/plugins/**`.

## Security

- Never commit `.env`, `auth_info/`, or the session encryption key.
- Keep phone numbers in GitHub Actions Secrets, not in tracked files.
- Do not add arbitrary `.eval` or shell-execution commands.
- Treat user URLs as untrusted and validate domains before downloading.
- Downloaded documents are capped at WhatsApp's 2 GB document-size ceiling; actual upload success also depends on WhatsApp and runner/network conditions.
