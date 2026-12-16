import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { resolveInstallLockPath, withSyncFileLock } from "../adapters/install.js";
import { resolveStateDir } from "../herdr/state-dir.js";
import { activeThemeName, type ArcPaletteMode, renderThemeFiles, THEME_TARGETS, type ThemeTarget, themeName } from "./arc-map.js";
import { assertOnlyChanged, type ConfigFormat, getConfigValue, removeInserted, setConfigValue } from "./config-edit.js";

export const UNSUPPORTED_THEME_CLIENTS = ["kiro", "antigravity"] as const;

export interface ThemeOptions {
  targets?: ThemeTarget[];
  mode?: ArcPaletteMode;
  activate?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  registryPath?: string;
}

export interface ThemeAction {
  target: ThemeTarget;
  subject: string;
  status: string;
  note?: string;
}

export interface ThemeStatus {
  target: ThemeTarget;
  client: "present" | "absent";
  files: Array<{ path: string; state: "installed" | "modified" | "missing" | "foreign" }>;
  activation: "active" | "inactive";
  current?: unknown;
}

interface EditRecord {
  path: string[];
  applied: unknown;
  previous?: unknown;
  inserted?: string;
  at?: number;
}

interface Activation {
  target: ThemeTarget;
  edits: EditRecord[];
  backup?: string;
}

interface Registry {
  version: 1;
  files: Record<string, { target: ThemeTarget; sha256: string }>;
  activations: Record<string, Activation>;
}

interface Layout {
  dir: string;
  themesDir: string;
  config: string;
  format: ConfigFormat;
  wanted: (mode: ArcPaletteMode) => Array<{ path: string[]; value: unknown }>;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function homeDir(env: NodeJS.ProcessEnv): string {
  const home = env.HOME?.trim();
  return home && isAbsolute(home) ? home : homedir();
}

function envDir(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = env[name]?.trim();
  return value && isAbsolute(value) ? value : fallback;
}

function layoutFor(target: ThemeTarget, env: NodeJS.ProcessEnv): Layout {
  const home = homeDir(env);
  if (target === "pi") {
    const dir = envDir(env, "PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    return {
      dir,
      themesDir: join(dir, "themes"),
      config: join(dir, "settings.json"),
      format: "json",
      wanted: (mode) => [{ path: ["theme"], value: activeThemeName(target, mode) }],
    };
  }
  if (target === "opencode") {
    const dir = join(envDir(env, "XDG_CONFIG_HOME", join(home, ".config")), "opencode");
    return {
      dir,
      themesDir: join(dir, "themes"),
      config: join(dir, "cli.json"),
      format: "json",
      wanted: (mode) => [
        { path: ["theme", "name"], value: activeThemeName(target, mode) },
        { path: ["theme", "mode"], value: mode },
      ],
    };
  }
  if (target === "kimi") {
    const dir = envDir(env, "KIMI_CODE_HOME", join(home, ".kimi-code"));
    return {
      dir,
      themesDir: join(dir, "themes"),
      config: join(dir, "tui.toml"),
      format: "toml",
      wanted: (mode) => [{ path: ["theme"], value: activeThemeName(target, mode) }],
    };
  }
  const dir = envDir(env, "CODEX_HOME", join(home, ".codex"));
  return {
    dir,
    themesDir: join(dir, "themes"),
    config: join(dir, "config.toml"),
    format: "toml",
    wanted: (mode) => [{ path: ["tui", "theme"], value: activeThemeName(target, mode) }],
  };
}

function resolveReal(path: string): string {
  const tail: string[] = [];
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync(current), ...tail);
}

function fileState(path: string): "missing" | "file" | "other" {
  try {
    return lstatSync(path).isFile() ? "file" : "other";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

function writeAtomic(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { mode, flag: "wx" });
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      void 0;
    }
    throw err;
  }
}

function emptyRegistry(): Registry {
  return { version: 1, files: {}, activations: {} };
}

function loadRegistry(path: string): Registry {
  if (!existsSync(path)) return emptyRegistry();
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Registry>;
  if (parsed.version !== 1 || typeof parsed.files !== "object" || typeof parsed.activations !== "object") {
    throw new Error(`Unrecognized theme registry: ${path}`);
  }
  return parsed as Registry;
}

function registryLocation(options: ThemeOptions): string {
  const env = options.env ?? process.env;
  return resolveReal(options.registryPath ?? join(resolveStateDir(env), "themes.json"));
}

function withRegistry<T>(options: ThemeOptions, run: (registry: Registry) => T): T {
  const location = registryLocation(options);
  if (options.dryRun) return run(loadRegistry(location));
  return withSyncFileLock(resolveInstallLockPath(location), () => {
    const fresh = loadRegistry(location);
    const before = JSON.stringify(fresh);
    try {
      return run(fresh);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      throw new Error((err as Error).message, { cause: err });
    } finally {
      if (JSON.stringify(fresh) !== before) {
        if (Object.keys(fresh.files).length === 0 && Object.keys(fresh.activations).length === 0) {
          if (existsSync(location)) unlinkSync(location);
        } else {
          writeAtomic(location, `${JSON.stringify(fresh, null, 2)}\n`, 0o600);
        }
      }
    }
  });
}

function installFile(
  target: ThemeTarget,
  dest: string,
  content: string,
  registry: Registry,
  dryRun: boolean,
): { status: string; note?: string } {
  const state = fileState(dest);
  if (state === "other") return { status: "skipped", note: "not a regular file" };
  const next = sha256(content);
  const entry = registry.files[dest];
  if (state === "file") {
    const current = sha256(readFileSync(dest));
    if (!entry) return { status: "skipped", note: "exists and was not created by herdr-jev" };
    if (current !== entry.sha256) return { status: "skipped", note: "modified since install" };
    if (current === next) return { status: "unchanged" };
  }
  if (!dryRun) {
    writeAtomic(dest, content, 0o644);
    registry.files[dest] = { target, sha256: next };
  }
  return { status: state === "file" ? "updated" : "created" };
}

const STUCK_NOTE = "the inserted theme key cannot be undone automatically; remove it by hand and run uninstall again";

function ours(value: unknown): boolean {
  return value === themeName("dark") || value === themeName("light");
}

function revertEdits(format: ConfigFormat, source: string, edits: EditRecord[]): { text: string; skipped: EditRecord[]; stuck: boolean } {
  let text = source;
  let stuck = false;
  const skipped: EditRecord[] = [];
  for (const edit of [...edits].reverse()) {
    const current = getConfigValue(format, text, edit.path);
    if (!same(current, edit.applied) && !ours(current)) {
      skipped.push(edit);
      continue;
    }
    if (edit.inserted === undefined) {
      text = setConfigValue(format, text, edit.path, edit.previous).text;
      continue;
    }
    const reverted = removeInserted(text, edit.inserted, edit.at);
    if (reverted === undefined) {
      skipped.push(edit);
      stuck = true;
    } else text = reverted;
  }
  if (edits.length > 0) getConfigValue(format, text, edits[0].path);
  return { text, skipped, stuck };
}

function activate(
  target: ThemeTarget,
  layout: Layout,
  config: string,
  mode: ArcPaletteMode,
  registry: Registry,
  dryRun: boolean,
): { status: string; note?: string } {
  if (fileState(config) !== "file") return { status: "skipped", note: "config file not found" };
  const original = readFileSync(config, "utf8");
  const existing = registry.activations[config];
  let text = original;
  let stale: EditRecord[] = [];
  const edits: EditRecord[] = [];
  try {
    if (existing) {
      const reverted = revertEdits(layout.format, original, existing.edits);
      if (reverted.stuck) return { status: "skipped", note: STUCK_NOTE };
      text = reverted.text;
      stale = reverted.skipped;
    }
    for (const { path, value } of layout.wanted(mode)) {
      const current = getConfigValue(layout.format, text, path);
      if (same(current, value)) continue;
      const result = setConfigValue(layout.format, text, path, value);
      edits.push({ path, applied: value, ...(result.inserted === undefined ? { previous: current } : { inserted: result.inserted, at: result.at }) });
      text = result.text;
    }
  } catch (err) {
    return { status: "skipped", note: `unsupported config layout (${(err as Error).message})` };
  }
  if (text === original) return { status: "unchanged", note: "theme already active" };
  try {
    assertOnlyChanged(layout.format, original, text, [...layout.wanted(mode), ...(existing?.edits ?? [])].map((entry) => entry.path));
  } catch (err) {
    return { status: "failed", note: `activation failed: ${(err as Error).message}; config left unchanged` };
  }
  if (dryRun) return { status: "would-activate" };
  const backup = `${config}.jev-theme.bak`;
  let ownedBackup = existing?.backup;
  if (fileState(backup) === "missing") {
    copyFileSync(config, backup);
    chmodSync(backup, 0o600);
    ownedBackup = backup;
  }
  writeAtomic(config, text, statSync(config).mode & 0o777);
  const kept = stale.filter((old) => !edits.some((fresh) => same(fresh.path, old.path)));
  registry.activations[config] = { target, edits: [...kept, ...edits], ...(ownedBackup ? { backup: ownedBackup } : {}) };
  return { status: "activated" };
}

export function installThemes(options: ThemeOptions = {}): ThemeAction[] {
  const env = options.env ?? process.env;
  const mode = options.mode ?? "dark";
  const dryRun = Boolean(options.dryRun);
  const targets = options.targets ?? [...THEME_TARGETS];
  const actions: ThemeAction[] = [];
  const seen = new Set<string>();
  const owned = new Map<string, boolean>();
  const record = (target: ThemeTarget, subject: string, result: { status: string; note?: string }) =>
    actions.push({ target, subject, ...result });
  return withRegistry({ ...options, dryRun }, (registry) => {
    for (const target of targets) {
      const layout = layoutFor(target, env);
      if (!options.targets && !existsSync(layout.dir)) {
        record(target, layout.dir, { status: "skipped", note: "client directory not found" });
        continue;
      }
      let activeFile: { dest: string; note?: string } | undefined;
      for (const file of renderThemeFiles(target)) {
        const dest = join(resolveReal(layout.themesDir), file.fileName);
        if (file.name === activeThemeName(target, mode)) activeFile = { dest };
        if (seen.has(dest)) {
          record(target, dest, { status: "unchanged", note: "shared with another target" });
          continue;
        }
        seen.add(dest);
        const result = installFile(target, dest, file.content, registry, dryRun);
        owned.set(dest, result.status !== "skipped");
        if (activeFile?.dest === dest) activeFile.note = result.note;
        record(target, dest, result);
      }
      if (options.activate) {
        const config = resolveReal(layout.config);
        if (seen.has(config)) record(target, config, { status: "unchanged", note: "shared with another target" });
        else if (activeFile && owned.get(activeFile.dest) === false) {
          record(target, config, {
            status: "skipped",
            note: `activation skipped, active theme left unchanged: ${basename(activeFile.dest)} ${activeFile.note ?? "was not installed by herdr-jev"}`,
          });
        } else {
          seen.add(config);
          record(target, config, activate(target, layout, config, mode, registry, dryRun));
        }
      }
    }
    return actions;
  });
}

function restore(config: string, format: ConfigFormat, activation: Activation, dryRun: boolean): { status: string; note?: string } {
  if (fileState(config) !== "file") return { status: "skipped", note: "config file not found" };
  const source = readFileSync(config, "utf8");
  let reverted: ReturnType<typeof revertEdits>;
  try {
    reverted = revertEdits(format, source, activation.edits);
  } catch (err) {
    return { status: "skipped", note: `unsupported config layout (${(err as Error).message})` };
  }
  if (reverted.stuck) return { status: "skipped", note: STUCK_NOTE };
  if (reverted.text !== source) {
    try {
      assertOnlyChanged(format, source, reverted.text, activation.edits.map((edit) => edit.path));
    } catch (err) {
      return { status: "failed", note: `restore failed: ${(err as Error).message}; config left unchanged` };
    }
  }
  if (!dryRun && reverted.text !== source) writeAtomic(config, reverted.text, statSync(config).mode & 0o777);
  if (reverted.skipped.length > 0) {
    const changed = reverted.skipped.map((edit) => edit.path.join(".")).join(", ");
    return { status: "kept", note: `changed since activation: ${changed}${activation.backup ? `; backup kept at ${activation.backup}` : ""}` };
  }
  if (!dryRun && activation.backup && fileState(activation.backup) === "file") unlinkSync(activation.backup);
  return { status: dryRun ? "would-restore" : "restored" };
}

export function uninstallThemes(options: ThemeOptions = {}): ThemeAction[] {
  const env = options.env ?? process.env;
  const dryRun = Boolean(options.dryRun);
  const targets = new Set<ThemeTarget>(options.targets ?? THEME_TARGETS);
  const actions: ThemeAction[] = [];
  const unrestored = new Set<ThemeTarget>();
  return withRegistry({ ...options, dryRun }, (registry) => {
    for (const [config, activation] of Object.entries(registry.activations)) {
      if (!targets.has(activation.target)) continue;
      const result = restore(config, layoutFor(activation.target, env).format, activation, dryRun);
      actions.push({ target: activation.target, subject: config, ...result });
      if (result.status === "skipped" || result.status === "failed") unrestored.add(activation.target);
      else if (!dryRun) delete registry.activations[config];
    }
    for (const [path, entry] of Object.entries(registry.files)) {
      if (!targets.has(entry.target)) continue;
      if (unrestored.has(entry.target)) {
        actions.push({ target: entry.target, subject: path, status: "kept", note: "active theme not restored" });
        continue;
      }
      const state = fileState(path);
      if (state === "missing") actions.push({ target: entry.target, subject: path, status: "missing" });
      else if (state === "other") actions.push({ target: entry.target, subject: path, status: "kept", note: "not a regular file" });
      else if (state === "file" && sha256(readFileSync(path)) !== entry.sha256) {
        actions.push({ target: entry.target, subject: path, status: "kept", note: "modified since install" });
      } else {
        if (!dryRun && state === "file") unlinkSync(path);
        actions.push({ target: entry.target, subject: path, status: dryRun ? "would-remove" : "removed" });
      }
      if (!dryRun) delete registry.files[path];
    }
    return actions;
  });
}

export function themeStatus(options: ThemeOptions = {}): ThemeStatus[] {
  const env = options.env ?? process.env;
  const registry = loadRegistry(registryLocation(options));
  return (options.targets ?? [...THEME_TARGETS]).map((target) => {
    const layout = layoutFor(target, env);
    const files = renderThemeFiles(target).map((file) => {
      const path = join(resolveReal(layout.themesDir), file.fileName);
      const state = fileState(path);
      const entry = registry.files[path];
      let result: ThemeStatus["files"][number]["state"] = "missing";
      if (state === "file") {
        if (!entry) result = "foreign";
        else result = sha256(readFileSync(path)) === entry.sha256 ? "installed" : "modified";
      }
      return { path, state: result };
    });
    const config = resolveReal(layout.config);
    const activation = registry.activations[config];
    let current: unknown;
    try {
      const probe = layout.wanted("dark")[0].path;
      current = fileState(config) === "file" ? getConfigValue(layout.format, readFileSync(config, "utf8"), probe) : undefined;
    } catch {
      current = undefined;
    }
    const active = Boolean(activation) && activation.edits.every((edit) => {
      try {
        return same(getConfigValue(layout.format, readFileSync(config, "utf8"), edit.path), edit.applied);
      } catch {
        return false;
      }
    });
    return {
      target,
      client: existsSync(layout.dir) ? "present" : "absent",
      files,
      activation: active ? "active" : "inactive",
      ...(current === undefined ? {} : { current }),
    };
  });
}
