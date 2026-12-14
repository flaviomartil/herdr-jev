import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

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
  if (xdg && isAbsolute(xdg)) return join(xdg, "opencode", "plugins", "herdr-jev.js");
  const home = env.HOME?.trim();
  const baseHome = home && isAbsolute(home) ? home : homedir();
  return join(baseHome, ".config", "opencode", "plugins", "herdr-jev.js");
}

export function defaultOpencodePluginSource(): string {
  return resolve(import.meta.dir, "../../adapters/opencode/herdr-jev.js");
}

function assertSafeTargetFile(filePath: string, label: string): boolean {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing ${label} symlink: ${filePath}`);
  }
  if (stat.isDirectory() || !stat.isFile()) {
    throw new Error(`Refusing non-file ${label}: ${filePath}`);
  }
  return true;
}

export function installAdapter(target: string, options: InstallAdapterOptions = {}): InstallAdapterResult {
  const normalized = target.trim().toLowerCase();
  if (normalized !== "opencode") {
    throw new Error(`Unsupported adapter target "${target}". Supported targets: opencode.`);
  }

  const env = options.env ?? process.env;
  const sourcePath = resolve(options.sourcePath ?? defaultOpencodePluginSource());
  if (!existsSync(sourcePath)) {
    throw new Error(`Adapter source file not found: ${sourcePath}`);
  }

  const rawDest = (options.destPath ?? defaultOpencodePluginDest(env)).trim();
  if (!rawDest || !isAbsolute(rawDest)) {
    throw new Error(`Destination path must be non-empty and absolute: "${rawDest}"`);
  }
  const destPath = resolve(rawDest);
  if (!destPath.endsWith(".js")) {
    throw new Error(`Destination path must end with .js: ${destPath}`);
  }

  const rawBackup = (options.backupPath ?? `${destPath}.bak`).trim();
  if (!rawBackup || !isAbsolute(rawBackup)) {
    throw new Error(`Backup path must be non-empty and absolute: "${rawBackup}"`);
  }
  const backupPath = resolve(rawBackup);

  if (destPath === sourcePath) {
    throw new Error(`Destination path cannot match source path: ${destPath}`);
  }
  if (destPath === backupPath) {
    throw new Error(`Destination path cannot match backup path: ${destPath}`);
  }

  const destExists = assertSafeTargetFile(destPath, "destination");
  const dryRun = Boolean(options.dryRun);
  const sourceContent = readFileSync(sourcePath, "utf8");
  const currentContent = destExists ? readFileSync(destPath, "utf8") : null;
  const changed = currentContent !== sourceContent;
  const shouldBackup = destExists && changed;

  if (!dryRun && changed) {
    if (shouldBackup) {
      assertSafeTargetFile(backupPath, "backup");
    }
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
    const tmp = `${destPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    let backupTmp: string | null = null;
    try {
      if (shouldBackup) {
        mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
        backupTmp = `${backupPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
        copyFileSync(destPath, backupTmp);
        try {
          chmodSync(backupTmp, 0o600);
        } catch {
          void 0;
        }
      }
      writeFileSync(tmp, sourceContent, { mode: 0o600, flag: "wx" });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        void 0;
      }
      if (backupTmp) renameSync(backupTmp, backupPath);
      renameSync(tmp, destPath);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        void 0;
      }
      if (backupTmp) {
        try {
          unlinkSync(backupTmp);
        } catch {
          void 0;
        }
      }
      throw err;
    }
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
