# OmniBot

A modular WhatsApp bot foundation using Baileys. Phase 1 includes QR/pairing authentication, reconnect handling, plugin discovery, command parsing, basic permissions, rate limiting, logging, and starter commands.

> **Important:** Baileys is an unofficial WhatsApp Web integration. Use responsibly and understand that unofficial automation may violate WhatsApp terms or lead to account restrictions. This starter does not bypass WhatsApp protections.

## Requirements
- Node.js 20.11+
- A WhatsApp account with Linked Devices available
- A terminal for first-time QR/pairing

## Setup
```bash
npm install
cp .env.example .env
```
Edit `.env`. With `AUTH_METHOD=both`, an interactive terminal lets you choose QR or pairing code at startup. For non-interactive hosting set `AUTH_METHOD=qr` or `AUTH_METHOD=pairing`. Pairing requires `PAIRING_PHONE_NUMBER` in international format, digits only.

Then run:
```bash
npm start
```

Scan the QR using WhatsApp → Linked devices, or enter the pairing code in Linked devices → Link with phone number.

## Commands
- `.help` / `.menu` — categorized command list
- `.ping` — response check
- `.runtime` — process uptime
- `.plugins` — owner-only plugin list

Commands are auto-loaded from `src/plugins/**`. Each plugin exports a default object with `name`, optional `aliases`, `category`, `description`, and `execute(context)`.

## Security
- Never commit `.env` or `auth_info/`.
- Do not add arbitrary `.eval` or shell-execution commands.
- Treat user URLs as untrusted. Future download plugins must block private-network destinations, cap size, validate content type, and clean temporary files.
- Rate limiting is currently in-memory; persistent limits will be added later.
- Phase 1 does not download arbitrary URLs.

## Hosting
GitHub Actions runs checks; it is not a permanent WhatsApp host. A continuously running VPS or always-on Node host is needed for 24/7 operation. Free tiers may sleep, reclaim instances, or have regional limits.
