# OmniBot

A modular WhatsApp bot built with Baileys, with search/download plugins, QR and pairing authentication, reconnect handling, command parsing, permissions, rate limiting, and progress updates.

> **Important:** Baileys is an unofficial WhatsApp Web integration. Use responsibly. Unofficial automation may violate WhatsApp's terms or result in account restrictions. This project does not bypass WhatsApp protections.

## GitHub Actions setup

After forking the repository:

1. Open `settings.txt` and replace `YOUR_NUMBER` with your WhatsApp number in international format (country code plus digits, no plus sign or spaces). Optionally set `OWNER_NUMBER`; if left blank, the bot number is the owner.
2. Create a **fine-grained personal access token** from **GitHub Settings → Developer settings → Personal access tokens → Fine-grained tokens**. Select this fork only and grant **Actions: Read and write** permission.
3. In this fork, open **Settings → Secrets and variables → Actions → New repository secret**. Name it `SESSION_KEY_SETUP_TOKEN` and paste the token.
4. Run **Actions → Generate Session Encryption Key → Run workflow**. It generates a random 256-bit key, encrypts it for GitHub, stores it directly as `SESSION_ENCRYPTION_KEY`, and deletes the temporary `SESSION_KEY_SETUP_TOKEN` repository secret. The key itself is never printed in the workflow log. This is a one-time setup workflow; it does not rotate an existing key. Revoke the fine-grained token from your GitHub account settings after the workflow succeeds.
5. Run **Actions → OmniBot WhatsApp → Run workflow**.
6. On the first run, enter the pairing code shown in the Actions log in WhatsApp → Linked devices → Link with phone number.

The bot number and normal configuration live in `settings.txt`; the encryption key stays in GitHub Secrets. Never put the encryption key in `settings.txt` or commit it to the repository.
### Persistent WhatsApp login

After the bot stops at its scheduled runner checkpoint, the workflow encrypts the Baileys `auth_info/` directory using AES-256-GCM and uploads only the encrypted archive as a GitHub Actions artifact. Each `BOT_NUMBER` gets a separate artifact, so changing the number starts or restores that number’s own WhatsApp session. Switching back to a previously used number restores its earlier session instead of requiring another pairing. On the next run, the workflow downloads and decrypts the latest saved artifact for the configured number automatically.

- Generate the key once per fork and keep the same `SESSION_ENCRYPTION_KEY` secret for every run.\n- To switch accounts, edit `BOT_NUMBER` in `settings.txt` and run the workflow. Each number is isolated; the first run for a new number asks you to pair it. Switching back restores its own saved session.\n- The first run after this update can migrate the old shared session only if its saved WhatsApp identity matches the configured `BOT_NUMBER`; a mismatched session is never reused.
- The plain `auth_info/` directory is ignored by Git and is never committed.
- If you lose or replace the key, the old session cannot be decrypted and you will need to pair again.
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
- Keep `SESSION_ENCRYPTION_KEY` in GitHub Actions Secrets.
- Do not add arbitrary `.eval` or shell-execution commands.
- Treat user URLs as untrusted and validate domains before downloading.
- Downloaded documents are capped at WhatsApp's 2 GB document-size ceiling; actual upload success also depends on WhatsApp and runner/network conditions.
