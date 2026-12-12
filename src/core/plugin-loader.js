import { readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function walk(directory) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(fullPath));
    else if (entry.isFile() && entry.name.endsWith(".js")) files.push(fullPath);
  }
  return files.sort();
}

export async function loadPlugins(directory, logger = console) {
  const files = await walk(directory);
  const plugins = [];
  const names = new Set();
  for (const file of files) {
    try {
      const module = await import(pathToFileURL(file).href + "?loaded=" + Date.now());
      const plugin = module.default;
      if (!plugin || typeof plugin.name !== "string" || typeof plugin.execute !== "function") {
        throw new Error("Plugin must export default { name, execute() }");
      }
      const name = plugin.name.toLowerCase();
      if (names.has(name)) throw new Error("Duplicate plugin name: " + name);
      names.add(name);
      plugins.push({ aliases: [], category: "other", description: "No description provided", ...plugin, name });
      logger.info?.({ plugin: name, file }, "Plugin loaded");
    } catch (error) {
      logger.error?.({ err: error, file }, "Plugin skipped");
    }
  }
  return plugins;
}
