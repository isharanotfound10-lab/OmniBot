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
6. On the first run for each number, enter the pairing code shown in the single Actions job log in WhatsApp → Linked devices → Link with phone number.

### Multiple WhatsApp accounts in one Actions run

- One GitHub Actions workflow run starts one Ubuntu runner and one supervisor process. Each selected WhatsApp number runs as its own independent Node.js child process inside that same job.
- Choose `all` to start every configured bot, or indexes such as `1` or `1,2` to choose which bots start initially. Any configured bot can be started later from a running bot using `.rerun 2`; use `.rerun 1` or `.rerun all` to restart other accounts or every account.
- `.status` shows the state of all configured bot processes. The supervisor commands are owner-only.
- A bot restart gracefully stops only that bot, flushes its WhatsApp credentials, and starts it again. It does not start another GitHub Actions run and does not intentionally disconnect the other bot processes.
- Each bot has a separate WhatsApp auth folder, data folder, temporary folder, and encrypted session backup. The optional `OWNER_NUMBER` remains a shared owner for every bot; each bot account is also its own owner.
- Separate workflow runs are serialized so they cannot compete for the same WhatsApp sessions. The workflow accepts up to 20 configured accounts.

### Persistent WhatsApp login

The supervisor workflow encrypts each bot's separate Baileys auth directory using AES-256-GCM. The encrypted per-number folders are uploaded together in one Actions artifact. On the next run, the workflow restores each number independently.

- Generate the key once per fork and keep the same `SESSION_ENCRYPTION_KEY` secret.
- A new number requires pairing once. Switching back to a previously connected number restores its saved session.
- The plain `auth_info/` directory is ignored by Git and is never committed.
- Losing or replacing the encryption key means saved sessions cannot be decrypted.
- Session artifacts are retained for 90 days.
- You can use **Cancel workflow** to stop a running bot. The bot handles the interrupt, flushes its latest credentials, and the workflow's cleanup steps encrypt and upload the connected session before exiting. This requires the runner to reach its cleanup steps; a forced runner termination or hard kill cannot guarantee a backup.
- If WhatsApp rejects a restored session (logged-out/401), OmniBot deletes that rejected local auth folder and restarts in fresh-pairing mode. The new pairing code appears in that account's Actions log. The workflow writes an invalidation marker so it will not keep restoring the rejected backup if pairing is interrupted.
- A session is backed up only after WhatsApp has successfully connected. Cancelling before the first successful connection/pairing cannot produce a usable session backup.

### GitHub-hosted runner limit

GitHub-hosted jobs cannot run forever; all selected bot processes run together for about **5 hours 50 minutes**, then shut down cleanly and save their encrypted sessions. Start the workflow again to continue. This is not 24/7 hosting; the bot is offline between workflow runs.

## Remote dashboard (GitHub Actions)

The optional mobile-first remote dashboard runs beside the WhatsApp supervisor on the same Actions runner and is exposed through a Cloudflare Quick Tunnel. It is available only while that workflow run is active.

Before enabling it, add these repository Actions secrets under **Settings → Secrets and variables → Actions**:

- `DASHBOARD_USERNAME`: a dedicated dashboard login name.
- `DASHBOARD_PASSWORD`: any non-empty password you choose. Use a strong, unique password; do not reuse your GitHub or WhatsApp password.

If either secret is missing or empty, the workflow leaves the dashboard disabled and continues starting OmniBot normally. The tunnel URL is written to the Actions run summary. The password is never printed by the workflow.

The dashboard foundation currently provides authenticated runner overview and captured supervisor logs. Download job controls, writable settings, bot-account status and historical statistics require their respective runtime instrumentation stages; those pages explicitly report when data is not yet available and never show fabricated sample values. The dashboard does not expose a shell, session files, GitHub tokens, or WhatsApp credentials.

The dashboard listens only on the runner's loopback interface. Authentication uses an HttpOnly, Secure, SameSite=Strict session cookie; API routes require an authenticated session. Because this repository is public, treat the tunnel URL and Actions logs as public information. The login password is not printed in logs; the dashboard remains protected by the separate password secret. Never share that password or grant untrusted users access to repository Actions secrets.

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
