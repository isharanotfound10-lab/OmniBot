import { proto } from "@whiskeysockets/baileys";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_PER_CHAT = 500;
const MAX_TOTAL = 5000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function timestampOf(message) {
  const value = message?.messageTimestamp;
  const timestamp = typeof value?.toNumber === "function" ? value.toNumber() : Number(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
}

function unwrapContent(message) {
  let content = message?.message || {};
  for (let depth = 0; depth < 5; depth += 1) {
    const wrapped = content.ephemeralMessage?.message
      || content.documentWithCaptionMessage?.message;
    if (!wrapped) break;
    content = wrapped;
  }
  return content;
}

function isViewOnce(message) {
  const content = message?.message || {};
  return Boolean(message?.key?.isViewOnce || content.viewOnceMessage
    || content.viewOnceMessageV2 || content.viewOnceMessageV2Extension);
}

function textOf(message) {
  const content = unwrapContent(message);
  const body = content.conversation
    || content.extendedTextMessage?.text
    || content.imageMessage?.caption
    || content.videoMessage?.caption
    || content.documentMessage?.caption
    || content.audioMessage?.caption
    || "";
  return String(body).trim();
}

function normalize(value) {
  return String(value || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function senderOf(message) {
  const key = message?.key || {};
  return key.participant || (key.fromMe ? key.remoteJid : message?.participant || key.remoteJid) || "";
}

function senderMatches(expected, message) {
  const wanted = normalize(expected);
  const key = message?.key || {};
  const candidates = [
    message?.pushName,
    senderOf(message),
    senderOf(message).split("@")[0].split(":")[0]
  ].map(normalize).filter(Boolean);
  return candidates.includes(wanted);
}

function parseClipboard(text) {
  const lines = String(text || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const parsed = [];
  for (const line of lines) {
    // Accept WhatsApp-style copied/exported lines, e.g. [12/15, 20:04] Alex: caption.
    const match = line.match(/^\[(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?,\s*(\d{1,2}):(\d{2})(?:\s*(AM|PM))?\]\s*([^:]+):\s*(.*)$/i);
    if (!match) return { error: "I couldn't read every line. Paste the selected messages in WhatsApp's [date, time] Sender: message format." };
    let [, first, second, year, hourText, minuteText, meridiem, sender, body] = match;
    let hour = Number(hourText);
    const minute = Number(minuteText);
    if (meridiem) {
      if (hour < 1 || hour > 12) return { error: "One of the copied timestamps is invalid." };
      hour = hour % 12 + (meridiem.toUpperCase() === "PM" ? 12 : 0);
    }
    parsed.push({
      first: Number(first), second: Number(second),
      year: year ? (Number(year) < 100 ? 2000 + Number(year) : Number(year)) : null,
      hour, minute, sender: sender.trim(), body: body.trim()
    });
  }
  return parsed.length ? { messages: parsed } : { error: "Paste the copied message lines after .forward <number or JID>." };
}

function localParts(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, month: "numeric", day: "numeric", year: "numeric",
    hour: "numeric", minute: "numeric", hourCycle: "h23"
  }).formatToParts(new Date(timestamp * 1000));
  return Object.fromEntries(parts.map(part => [part.type, Number(part.value)]));
}

function matchesDate(parsed, timestamp, timeZone) {
  const p = localParts(timestamp, timeZone);
  const sameTime = p.hour === parsed.hour && p.minute === parsed.minute;
  const sameYear = parsed.year == null || p.year === parsed.year;
  const dateMatches =
    (p.month === parsed.first && p.day === parsed.second) ||
    (p.day === parsed.first && p.month === parsed.second);
  return sameTime && sameYear && dateMatches;
}

export class MessageCache {
  constructor(directory, { timeZone = process.env.MESSAGE_CACHE_TIME_ZONE || "Asia/Colombo" } = {}) {
    this.file = path.join(directory, ".omnibot-message-cache.json");
    this.timeZone = timeZone;
    this.records = [];
    this.loaded = false;
    this.writeQueue = Promise.resolve();
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const stored = JSON.parse(await readFile(this.file, "utf8"));
      if (stored.version === 1 && Array.isArray(stored.records)) this.records = stored.records;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    this.prune();
  }

  prune(now = Date.now()) {
    const cutoff = now - MAX_AGE_MS;
    this.records = this.records.filter(record =>
      record.savedAt >= cutoff && record.chat && record.message
    );
    const byChat = new Map();
    for (const record of this.records) {
      if (!byChat.has(record.chat)) byChat.set(record.chat, []);
      byChat.get(record.chat).push(record);
    }
    this.records = [];
    for (const records of byChat.values()) {
      this.records.push(...records.slice(-MAX_PER_CHAT));
    }
    this.records.sort((a, b) => a.savedAt - b.savedAt);
    if (this.records.length > MAX_TOTAL) this.records = this.records.slice(-MAX_TOTAL);
  }

  async save() {
    this.prune();
    const payload = JSON.stringify({ version: 1, records: this.records });
    this.writeQueue = this.writeQueue.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true });
      const temporary = this.file + ".tmp";
      await writeFile(temporary, payload, { mode: 0o600 });
      await rename(temporary, this.file);
    });
    return this.writeQueue;
  }

  async add(messages) {
    await this.load();
    const now = Date.now();
    for (const message of messages || []) {
      const chat = message?.key?.remoteJid;
      const id = message?.key?.id;
      if (!chat || !id || !message.message || chat === "status@broadcast" || isViewOnce(message)) continue;
      let encoded;
      try {
        encoded = Buffer.from(proto.WebMessageInfo.encode(message).finish()).toString("base64");
      } catch {
        continue;
      }
      const record = {
        chat, id, timestamp: timestampOf(message),
        sender: senderOf(message), pushName: String(message.pushName || ""),
        body: textOf(message), savedAt: now, message: encoded
      };
      this.records = this.records.filter(item => !(item.chat === chat && item.id === id));
      this.records.push(record);
    }
    if (messages?.length) await this.save();
  }

  async find(chat, clipboardText) {
    await this.load();
    const parsed = parseClipboard(clipboardText);
    if (parsed.error) {
      // Some clipboard/share actions copy only message text, without sender/time.
      // First try the entire copied block as one message (supports multiline bodies).
      const whole = this.records.filter(record =>
        record.chat === chat && normalize(record.body) === normalize(clipboardText)
      );
      if (whole.length === 1) return { messages: [this.decode(whole[0])] };
      if (whole.length > 1) {
        return { error: "That copied text matches multiple messages. Copy the timestamp/sender details so I can identify the originals safely." };
      }

      // If the clipboard contains several plain-text messages, treat each non-empty
      // line as one message. Every line must match exactly one cached original.
      const plainLines = String(clipboardText).split(/\\r?\\n/).map(line => line.trim()).filter(Boolean);
      if (plainLines.length < 2) return parsed;
      const selected = [];
      const used = new Set();
      for (const line of plainLines) {
        const candidates = this.records.filter(record =>
          record.chat === chat && !used.has(record.id) && normalize(record.body) === normalize(line)
        );
        if (candidates.length !== 1) {
          return {
            error: candidates.length
              ? "A copied line matches multiple messages. Copy timestamp/sender details to identify it safely."
              : `I couldn't find this copied line in the recent cache: "${line.slice(0, 80)}". Nothing was forwarded.`
          };
        }
        used.add(candidates[0].id);
        selected.push(this.decode(candidates[0]));
      }
      return { messages: selected };
    }

    const selected = [];
    const used = new Set();
    for (const line of parsed.messages) {
      const candidates = this.records.filter(record => {
        if (record.chat !== chat || used.has(record.id)) return false;
        const message = this.decode(record);
        return senderMatches(line.sender, message)
          && normalize(record.body) === normalize(line.body)
          && matchesDate(line, record.timestamp, this.timeZone);
      });
      if (candidates.length !== 1) {
        return {
          error: candidates.length
            ? `A copied line matches ${candidates.length} messages. I stopped to avoid forwarding the wrong one.`
            : `I couldn't find this message in the recent cache: "${line.body.slice(0, 80)}". The bot must have been online when it arrived.`
        };
      }
      used.add(candidates[0].id);
      selected.push(this.decode(candidates[0]));
    }
    return { messages: selected };
  }

  decode(record) {
    return proto.WebMessageInfo.decode(Buffer.from(record.message, "base64"));
  }
}

export { parseClipboard };
