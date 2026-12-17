import { harnessProbe, type HarnessProbe } from "./process-scope.js";
import { resolveHarnessBinary, resolveHarnessRoot } from "./binary.js";

export type HarnessRole = "implementer" | "executor" | "reviewer" | "advisor" | "researcher";

export interface ModelResolution {
  client: string;
  known: boolean;
  model: string;
  cliModel: string;
  effort: string | null;
  effortArgs: string[];
  bypassArgs: string[] | null;
  readonlyArgs: string[];
}

const PROBE_FAILURE_TTL_MS = 30_000;
const PROBE_SUCCESS_TTL_MS = 5 * 60_000;
const probeCache = new Map<string, { value: unknown; expires: number }>();

export function resetModelCaches(): void {
  probeCache.clear();
}

function remembered<T>(key: string, build: () => { value: T; ok: boolean }): T {
  const hit = probeCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value as T;
  const { value, ok } = build();
  probeCache.set(key, { value, expires: Date.now() + (ok ? PROBE_SUCCESS_TTL_MS : PROBE_FAILURE_TTL_MS) });
  return value;
}

function cacheKey(...parts: string[]): string {
  return [resolveHarnessBinary() ?? "", resolveHarnessRoot(), ...parts].join("\u0000");
}

function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0 && !item.includes("\0")) ? value as string[] : null;
}

export function parseModelResolution(value: any): ModelResolution | null {
  if (!value || typeof value !== "object" || typeof value.cliModel !== "string" || !value.cliModel.trim()) return null;
  const effortArgs = stringArray(value.effortArgs ?? []);
  const bypassArgs = value.bypassArgs === undefined || value.bypassArgs === null ? null : stringArray(value.bypassArgs);
  const readonlyArgs = stringArray(value.readonlyArgs ?? []);
  if (!effortArgs || !readonlyArgs || (bypassArgs === null && value.bypassArgs != null)) return null;
  return { client: String(value.client ?? ""), known: value.known === true, model: typeof value.model === "string" ? value.model : value.cliModel,
    cliModel: value.cliModel.trim(), effort: typeof value.effort === "string" ? value.effort : null, effortArgs, bypassArgs, readonlyArgs };
}

export function harnessModelResolve(input: { client: string; model: string; effort?: string; role?: HarnessRole }): ModelResolution | null {
  const key = cacheKey("model-resolve", input.client, input.model, input.effort ?? "", input.role ?? "");
  return remembered(key, () => {
    const probe = harnessProbe(["model-resolve", "--client", input.client, "--model", input.model,
      ...(input.effort ? ["--effort", input.effort] : []), ...(input.role ? ["--role", input.role] : [])]);
    const resolution = probe.ok ? parseModelResolution(probe.value) : null;
    return { value: resolution, ok: resolution !== null };
  });
}

export function harnessModelCatalog(client?: string): HarnessProbe<any> {
  const key = cacheKey("model-catalog", client ?? "");
  return remembered(key, () => {
    const probe = harnessProbe(["model-catalog", ...(client ? ["--client", client] : [])]);
    const result: HarnessProbe<any> = probe.ok && probe.value && typeof probe.value === "object" && probe.value.clients && typeof probe.value.clients === "object"
      ? probe : { ok: false, error: probe.ok ? "invalid_model_catalog" : probe.error, unsupported: probe.ok ? true : probe.unsupported };
    return { value: result, ok: result.ok };
  });
}

export interface TrustPolicy {
  trusted: boolean;
  reason: string;
}

export function harnessPolicyCheck(kind: "trust", path: string): TrustPolicy | null {
  const probe = harnessProbe(["policy-check", "--kind", kind, "--path", path]);
  const value = probe.value as any;
  if (!probe.ok || !value || typeof value.trusted !== "boolean") return null;
  return { trusted: value.trusted, reason: typeof value.reason === "string" ? value.reason : "unspecified" };
}
