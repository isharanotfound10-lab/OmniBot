# OmniBot

A modular WhatsApp bot built with Baileys, with search/download plugins, QR and pairing authentication, reconnect handling, command parsing, permissions, rate limiting, and progress updates.

> **Important:** Baileys is an unofficial WhatsApp Web integration. Use responsibly. Unofficial automation may violate WhatsApp's terms or result in account restrictions. This project does not bypass WhatsApp protections.

## GitHub Actions setup

After forking the repository:

1. Open `settings.txt` and set `BOT_NUMBERS` to one or more WhatsApp numbers in international format (country code plus digits, no plus sign or spaces), separated by commas. The first number is account 1, the second is account 2, and so on. For a single account, enter one number. Optionally set `OWNER_NUMBER`; if blank, each account's own number is its owner.
2. Create a **fine-grained personal access token** from **GitHub Settings → Developer settings → Personal access tokens → Fine-grained tokens**. Select this fork only and grant **Actions: Read and write** permission.
3. In this fork, open **Settings → Secrets and variables → Actions → New repository secret**. Name it `SESSION_KEY_SETUP_TOKEN` and paste the token.
4. Run **Actions → Generate Session Encryption Key → Run workflow**. It generates a random 256-bit key, stores it as `SESSION_ENCRYPTION_KEY`, and deletes the temporary setup token. The key is never printed in the workflow log. This is a one-time setup; revoke the token afterward.
5. Run **Actions → OmniBot WhatsApp → Run workflow**. In the `accounts` input, enter `all`, `1`, `2`, or a comma-separated selection such as `1,2`. Indexes refer to the order in `BOT_NUMBERS`.
6. On the first run for each number, enter the pairing code shown in that account's Actions job log in WhatsApp → Linked devices → Link with phone number.

### Multiple WhatsApp accounts

- Each selected account runs in its own parallel GitHub Actions job with its own Baileys process and encrypted session artifact.
- Sessions are stored independently by phone number. Selecting account 2 does not load or overwrite account 1's session.
- Choose `all` to start every configured account, or enter indexes such as `1` or `1,3` to start selected accounts.
- Add or remove numbers in `BOT_NUMBERS` without editing the workflow. Maximum 20 configured accounts.
- Separate workflow runs are serialized to avoid two runs competing for the same account. Accounts selected together run in parallel; one account failing does not cancel the others.
- For backwards compatibility, the old single-number `BOT_NUMBER` setting is still accepted if `BOT_NUMBERS` is absent.

### Persistent WhatsApp login

Each bot job encrypts its Baileys `auth_info/` directory using AES-256-GCM and uploads only the encrypted archive as an Actions artifact. Each number gets a separate artifact. On the next run, the workflow restores the saved artifact for that selected number.

- Generate the key once per fork and keep the same `SESSION_ENCRYPTION_KEY` secret.
- A new number requires pairing once. Switching back to a previously connected number restores its saved session.
- The old shared session is migrated only if its decrypted WhatsApp identity matches the selected number.
- The plain `auth_info/` directory is ignored by Git and is never committed.
- Losing or replacing the encryption key means saved sessions cannot be decrypted.
- Session artifacts are retained for 90 days.
- You can use **Cancel workflow** to stop a running bot. The bot handles the interrupt, flushes its latest credentials, and the workflow's cleanup steps encrypt and upload the connected session before exiting. This requires the runner to reach its cleanup steps; a forced runner termination or hard kill cannot guarantee a backup.
- If WhatsApp rejects a restored session (logged-out/401), OmniBot deletes that rejected local auth folder and restarts in fresh-pairing mode. The new pairing code appears in that account's Actions log. The workflow writes an invalidation marker so it will not keep restoring the rejected backup if pairing is interrupted.
- A session is backed up only after WhatsApp has successfully connected. Cancelling before the first successful connection/pairing cannot produce a usable session backup.

### GitHub-hosted runner limit

GitHub-hosted jobs cannot run forever; each selected account runs for about **5 hours 50 minutes**, then shuts down cleanly and saves its encrypted session. Start the workflow again to continue. This is not 24/7 hosting; the bot is offline between workflow runs.

## Local setup

Requirements: Node.js 20.11+, Python 3.12+, and a WhatsApp account with Linked Devices available.

```bash
npm install
python -m pip install -r requirements-download.txt
npm start
```

For local authentication, set `AUTH_METHOD=qr`, `pairing`, or `both`. Pairing requires `BOT_NUMBER` or `PAIRING_PHONE_NUMBER` in international format. Local multi-account operation requires separate processes with distinct `BOT_NUMBER`, `OWNER_NUMBER`, and `SESSION_DIR` environment variables.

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
