import { getKnownModels } from "../discovery/model-detector.js";
import { BASE_CLIENTS, resolveBaseClientKind } from "./aliases.js";
import { resolveDeclaredAlias, resolveModelAlias } from "./pins.js";
import type { BaseClientKind, ClientKind } from "../types/index.js";

export type ModelFit = "yes" | "unknown" | "no";

const UNLISTED: ReadonlySet<BaseClientKind> = new Set(["kiro", "cursor"]);
const MULTI_VENDOR: ReadonlySet<BaseClientKind> = new Set(["opencode"]);
const HOSTED_ELSEWHERE = /^gpt-oss/i;

function family(id: string): string {
  return id.trim().toLowerCase().split(/[-/.:]/, 1)[0] ?? "";
}

function singleVendorCanRun(id: string): boolean {
  return BASE_CLIENTS.some((base) => !UNLISTED.has(base) && !MULTI_VENDOR.has(base) && lists(base, id));
}

function listedAsTyped(base: BaseClientKind, id: string): boolean {
  return MULTI_VENDOR.has(base) && singleVendorCanRun(id);
}

function ownsFamilyOf(asTyped: boolean, id: string): boolean {
  return !asTyped || id.includes("/");
}

function resolveListed(base: BaseClientKind, id: string, asTyped: boolean): string {
  return asTyped ? resolveDeclaredAlias(base, id) : resolveModelAlias(base, id);
}

function modelFamily(asTyped: boolean, id: string): string | undefined {
  const trimmed = id.trim();
  if (HOSTED_ELSEWHERE.test(trimmed) || !ownsFamilyOf(asTyped, trimmed)) return undefined;
  return family(trimmed) || undefined;
}

function listedFamilies(asTyped: boolean, known: ReadonlySet<string>): Set<string> {
  return new Set([...known].filter((listed) => !HOSTED_ELSEWHERE.test(listed) && ownsFamilyOf(asTyped, listed)).map(family));
}

function lists(base: BaseClientKind, id: string): boolean {
  const known = getKnownModels(base);
  const asTyped = listedAsTyped(base, id);
  if (known.has(resolveListed(base, id, asTyped))) return true;
  const stem = modelFamily(asTyped, id);
  return stem !== undefined && listedFamilies(asTyped, known).has(stem);
}

function familyHolders(stem: string, id: string): BaseClientKind[] {
  return BASE_CLIENTS.filter((base) => !UNLISTED.has(base) && listedFamilies(listedAsTyped(base, id), getKnownModels(base)).has(stem));
}

export function namedAfterFamily(client: ClientKind, model: string): boolean {
  const base = resolveBaseClientKind(client);
  const id = model.trim();
  const asTyped = listedAsTyped(base, id);
  return modelFamily(asTyped, resolveListed(base, id, asTyped)) === base;
}

export function listsModelExactly(client: ClientKind, model: string): boolean {
  const base = resolveBaseClientKind(client);
  const id = model.trim();
  return id !== "" && getKnownModels(base).has(resolveListed(base, id, listedAsTyped(base, id)));
}

export function modelFit(client: ClientKind, model: string): ModelFit {
  const base = resolveBaseClientKind(client);
  if (UNLISTED.has(base)) return "unknown";
  const id = model.trim();
  if (!id) return "no";
  const known = getKnownModels(base);
  const asTyped = listedAsTyped(base, id);
  if (known.has(resolveListed(base, id, asTyped))) return "yes";
  const stem = modelFamily(asTyped, id);
  if (stem === undefined || !listedFamilies(asTyped, known).has(stem)) return "no";
  return familyHolders(stem, id).length > 1 && !namedAfterFamily(base, id) ? "unknown" : "yes";
}

export function canRunModel(client: ClientKind, model: string): boolean {
  return modelFit(client, model) !== "no";
}

export function capableClients(model: string): BaseClientKind[] {
  const id = model.trim();
  if (!id) return [];
  return BASE_CLIENTS.filter((base) => !UNLISTED.has(base) && lists(base, id));
}
