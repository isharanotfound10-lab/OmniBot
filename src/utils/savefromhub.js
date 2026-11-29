import { chromium } from "playwright";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

const CONVERTER_ORIGIN = "https://savefromhub.to";
const ALLOWED_DOWNLOAD_HOSTS = new Set(["ph.sf-converter.com"]);
const CONVERSION_TIMEOUT_MS = 60_000;

function safeDownloadUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function extractDownloadOptions(payload) {
  const raw = Array.isArray(payload?.url) ? payload.url : [];
  const options = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const downloadUrl = safeDownloadUrl(item.url || item.link || item.download_url);
    if (!downloadUrl) continue;
    const label = [
      item.quality, item.resolution, item.label, item.name, item.format,
      item.height, item.title
    ].filter(value => value !== undefined && value !== null).join(" ");
    const match = String(label).match(/(?:^|\D)(\d{3,4})\s*p?(?:\D|$)/i);
    const numericHeight = Number(item.height);
    const height = Number.isInteger(numericHeight) && numericHeight > 0
      ? numericHeight
      : (match ? Number(match[1]) : NaN);
    if (!Number.isInteger(height) || height < 144 || height > 4320) continue;
    options.push({ height, url: downloadUrl });
  }
  return [...new Map(options.map(option => [option.height, option])).values()]
    .sort((a, b) => b.height - a.height);
}

async function convertWithWebsite(videoUrl) {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage({ acceptDownloads: true });
    await page.goto(CONVERTER_ORIGIN, { waitUntil: "domcontentloaded", timeout: CONVERSION_TIMEOUT_MS });

    const fields = page.locator('input[type="url"], input[type="text"], textarea');
    let field = null;
    for (let i = 0; i < await fields.count(); i++) {
      const candidate = fields.nth(i);
      if (await candidate.isVisible()) {
        field = candidate;
        break;
      }
    }
    if (!field) throw new Error("SaveFromHub's video URL field was not found.");

    await field.fill(videoUrl);
    const conversionResponse = page.waitForResponse(
      item => item.url().includes("/api/convert") && item.request().method() === "POST",
      { timeout: CONVERSION_TIMEOUT_MS }
    );
    const submit = page.getByRole("button", { name: /download|convert|get download link/i }).first();
    if (await submit.count()) {
      await submit.click();
    } else {
      const fallback = page.locator('button[type="submit"], input[type="submit"]').first();
      if (!(await fallback.count())) throw new Error("SaveFromHub's Download button was not found.");
      await fallback.click();
    }

    const response = await conversionResponse;
    if (!response.ok()) throw new Error("SaveFromHub conversion returned HTTP " + response.status() + ".");
    const payload = await response.json();
    const options = extractDownloadOptions(payload);
    if (!options.length) {
      const message = payload?.error || payload?.message || "No usable MP4 qualities were returned.";
      throw new Error(String(message).slice(0, 220));
    }
    return options;
  } catch (error) {
    if (String(error?.message || "").includes("Executable doesn't exist")) {
      throw new Error("Chromium is not installed on this runner. Run npx playwright install chromium during setup.");
    }
    if (String(error?.message || "").includes("Timeout")) {
      throw new Error("SaveFromHub did not complete its normal conversion flow from this GitHub runner. It may be unavailable or blocking automated traffic.");
    }
    throw error;
  } finally {
    await browser?.close().catch(() => {});
  }
}

export async function downloadVideo(url, height, { onProgress } = {}) {
  const requestedHeight = Number(height);
  if (!Number.isInteger(requestedHeight) || requestedHeight < 144 || requestedHeight > 4320) {
    throw new Error("Invalid video quality.");
  }

  const options = await convertWithWebsite(url);
  const selected = options.find(option => option.height === requestedHeight);
  if (!selected) {
    throw new Error("SaveFromHub does not offer " + requestedHeight + "p for this video. Available: " +
      options.map(option => option.height + "p").join(", ") + ".");
  }

  const directory = await mkdtemp(path.join(tmpdir(), "omnibot-ph-"));
  const filePath = path.join(directory, "video-" + requestedHeight + "p.mp4");
  try {
    const response = await fetch(selected.url, {
      redirect: "follow",
      headers: { Referer: CONVERTER_ORIGIN + "/", "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10 * 60 * 1000)
    });
    if (!response.ok || !response.body) {
      throw new Error("The selected MP4 download returned HTTP " + response.status + ".");
    }
    const finalUrl = new URL(response.url);
    if (finalUrl.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(finalUrl.hostname)) {
      throw new Error("The converter redirected the download to an unexpected host.");
    }
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("text/html") || contentType.includes("application/json")) {
      throw new Error("The converter returned a webpage instead of an MP4 file.");
    }

    const total = Number(response.headers.get("content-length")) || 0;
    let received = 0;
    const meter = new TransformStream({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (total > 0 && onProgress) {
          const percent = Math.min(99, Math.floor(received / total * 100));
          Promise.resolve(onProgress(percent)).catch(() => {});
        }
        controller.enqueue(chunk);
      }
    });
    await pipeline(Readable.fromWeb(response.body.pipeThrough(meter)), createWriteStream(filePath));
    const details = await stat(filePath);
    if (!details.isFile() || details.size === 0) throw new Error("The downloaded MP4 file is empty.");
    Promise.resolve(onProgress?.(100)).catch(() => {});
    return {
      filePath,
      size: details.size,
      cleanup: () => rm(directory, { recursive: true, force: true })
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
