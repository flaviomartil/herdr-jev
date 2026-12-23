import { getKnownModels } from "../discovery/model-detector.js";
import { BASE_CLIENTS, resolveBaseClientKind } from "./aliases.js";
import { resolveModelAlias } from "./pins.js";
import type { BaseClientKind, ClientKind } from "../types/index.js";

export type ModelFit = "yes" | "unknown" | "no";

const UNLISTED: ReadonlySet<BaseClientKind> = new Set(["kiro", "cursor"]);
const HOSTED_ELSEWHERE = /^gpt-oss/i;

function family(id: string): string {
  return id.trim().toLowerCase().split(/[-/.:]/, 1)[0] ?? "";
}

function modelFamily(id: string): string | undefined {
  if (HOSTED_ELSEWHERE.test(id.trim())) return undefined;
  return family(id) || undefined;
}

function listedFamilies(known: ReadonlySet<string>): Set<string> {
  return new Set([...known].filter((listed) => !HOSTED_ELSEWHERE.test(listed)).map(family));
}

function lists(base: BaseClientKind, id: string): boolean {
  const known = getKnownModels(base);
  if (known.has(resolveModelAlias(base, id))) return true;
  const stem = modelFamily(id);
  return stem !== undefined && listedFamilies(known).has(stem);
}

function familyHolders(stem: string): BaseClientKind[] {
  return BASE_CLIENTS.filter((base) => !UNLISTED.has(base) && listedFamilies(getKnownModels(base)).has(stem));
}

export function namedAfterFamily(client: ClientKind, model: string): boolean {
  const base = resolveBaseClientKind(client);
  return modelFamily(resolveModelAlias(base, model.trim())) === base;
}

export function listsModelExactly(client: ClientKind, model: string): boolean {
  const base = resolveBaseClientKind(client);
  const id = model.trim();
  return id !== "" && getKnownModels(base).has(resolveModelAlias(base, id));
}

export function modelFit(client: ClientKind, model: string): ModelFit {
  const base = resolveBaseClientKind(client);
  if (UNLISTED.has(base)) return "unknown";
  const id = model.trim();
  if (!id) return "no";
  const known = getKnownModels(base);
  if (known.has(resolveModelAlias(base, id))) return "yes";
  const stem = modelFamily(id);
  if (stem === undefined || !listedFamilies(known).has(stem)) return "no";
  return familyHolders(stem).length > 1 && !namedAfterFamily(base, id) ? "unknown" : "yes";
}

export function canRunModel(client: ClientKind, model: string): boolean {
  return modelFit(client, model) !== "no";
}

export function capableClients(model: string): BaseClientKind[] {
  const id = model.trim();
  if (!id) return [];
  return BASE_CLIENTS.filter((base) => !UNLISTED.has(base) && lists(base, id));
}
