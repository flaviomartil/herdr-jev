import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface InstallAdapterOptions {
  dryRun?: boolean;
  sourcePath?: string;
  destPath?: string;
  backupPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallAdapterResult {
  applied: boolean;
  changed: boolean;
  backedUp: boolean;
  target: string;
  sourcePath: string;
  destPath: string;
  backupPath: string;
}

export function defaultOpencodePluginDest(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(xdg, "opencode", "plugins", "herdr-jev.js");
  const home = env.HOME?.trim() || homedir();
  return join(home, ".config", "opencode", "plugins", "herdr-jev.js");
}

export function defaultOpencodePluginSource(): string {
  return resolve(import.meta.dir, "../../adapters/opencode/herdr-jev.js");
}

export function installAdapter(target: string, options: InstallAdapterOptions = {}): InstallAdapterResult {
  const normalized = target.trim().toLowerCase();
  if (normalized !== "opencode") {
    throw new Error(`Unsupported adapter target "${target}". Supported targets: opencode.`);
  }

  const env = options.env ?? process.env;
  const sourcePath = options.sourcePath ?? defaultOpencodePluginSource();
  if (!existsSync(sourcePath)) {
    throw new Error(`Adapter source file not found: ${sourcePath}`);
  }
  const sourceContent = readFileSync(sourcePath, "utf8");
  const destPath = options.destPath ?? defaultOpencodePluginDest(env);
  const backupPath = options.backupPath ?? `${destPath}.bak`;
  const dryRun = Boolean(options.dryRun);

  const destExists = existsSync(destPath);
  const currentContent = destExists ? readFileSync(destPath, "utf8") : null;
  const changed = currentContent !== sourceContent;
  const shouldBackup = destExists && changed;

  if (!dryRun && changed) {
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o755 });
    if (shouldBackup) {
      mkdirSync(dirname(backupPath), { recursive: true, mode: 0o755 });
      copyFileSync(destPath, backupPath);
    }
    const tmp = `${destPath}.${process.pid}.tmp`;
    writeFileSync(tmp, sourceContent, { mode: 0o644 });
    renameSync(tmp, destPath);
  }

  return {
    applied: !dryRun && changed,
    changed,
    backedUp: !dryRun && shouldBackup,
    target: "opencode",
    sourcePath,
    destPath,
    backupPath,
  };
}
