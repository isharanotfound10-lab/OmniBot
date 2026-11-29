import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

export function getAvailableQualities(info) {
  const heights = new Set();
  for (const format of info?.formats || []) {
    const height = Number(format?.height);
    const hasVideo = format?.vcodec && format.vcodec !== "none";
    if (hasVideo && Number.isInteger(height) && height > 0) heights.add(height);
  }
  const fallbackHeight = Number(info?.height);
  if (!heights.size && Number.isInteger(fallbackHeight) && fallbackHeight > 0) heights.add(fallbackHeight);
  return [...heights].sort((a, b) => b - a);
}

export function buildFormatSelector(height) {
  const quality = Number(height);
  if (!Number.isInteger(quality) || quality < 144 || quality > 4320) {
    throw new Error("Invalid video quality.");
  }
  // Prefer the exact video resolution plus the best available audio track.
  // The second selector accepts a combined audio/video format at that same resolution.
  return `bestvideo[height=${quality}]+bestaudio/best[height=${quality}]`;
}

export async function inspectVideo(url) {
  const { stdout } = await execFileAsync("yt-dlp", [
    "--no-warnings", "--no-playlist", "--force-ipv4", "--socket-timeout", "30", "--skip-download", "--dump-single-json", url
  ], { maxBuffer: 50 * 1024 * 1024, timeout: 120_000 });
  return JSON.parse(stdout);
}

export async function downloadVideo(url, height, { onProgress } = {}) {
  const selector = buildFormatSelector(height);
  await execFileAsync("yt-dlp", ["--version"], { timeout: 10_000 });
  await execFileAsync("ffmpeg", ["-version"], { timeout: 10_000 });

  const directory = await mkdtemp(path.join(tmpdir(), "omnibot-ph-"));
  const outputTemplate = path.join(directory, "video.%(ext)s");

  try {
    const filePath = await new Promise((resolve, reject) => {
      const child = spawn("yt-dlp", [
        "--no-warnings",
        "--no-playlist",
        "--force-ipv4",
        "--socket-timeout", "30",
        "--newline",
        "--progress",
        "--progress-template", "download:%(progress._percent_str)s",
        "--format", selector,
        "--merge-output-format", "mp4",
        "--remux-video", "mp4",
        "--output", outputTemplate,
        "--print", "after_move:filepath",
        url
      ], { stdio: ["ignore", "pipe", "pipe"] });

      let stdout = "";
      let stderr = "";
      let lastProgress = -1;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", chunk => { stdout = (stdout + chunk).slice(-20_000); });
      child.stderr.on("data", chunk => {
        stderr = (stderr + chunk).slice(-20_000);
        const matches = [...chunk.matchAll(/download:\s*([\d.]+)%/g)];
        for (const match of matches) {
          const percent = Math.min(100, Math.max(0, Math.floor(Number(match[1]) / 10) * 10));
          if (percent > lastProgress) {
            lastProgress = percent;
            Promise.resolve(onProgress?.(percent)).catch(() => {});
          }
        }
      });
      child.once("error", reject);
      child.once("close", code => {
        if (code !== 0) {
          reject(new Error((stderr.trim().split("\n").slice(-5).join(" ") || `yt-dlp exited with code ${code}`).slice(0, 900)));
          return;
        }
        const printedPath = stdout.trim().split("\n").filter(Boolean).at(-1);
        resolve(printedPath || null);
      });
    });

    let finalPath = filePath;
    if (!finalPath) {
      const files = await readdir(directory);
      const candidate = files.find(name => /\.(mp4|mkv|webm|mov)$/i.test(name));
      if (candidate) finalPath = path.join(directory, candidate);
    }
    if (!finalPath) throw new Error("yt-dlp finished but did not produce a video file.");
    const details = await stat(finalPath);
    if (!details.isFile() || details.size === 0) throw new Error("The downloaded video file is empty.");
    return { filePath: finalPath, size: details.size, cleanup: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
