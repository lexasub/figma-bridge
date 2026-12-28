import { z } from "./schema";
import { method, requireNode } from "./protocol";
import { serialize } from "./serialize";

type VariablesApi = VariablesAPI & { getSubscribedVariables?: () => Variable[] };

type Color = { r: number; g: number; b: number; a: number };

function colorOf(value: unknown): Color | null {
  if (!value || typeof value !== "object") return null;
  if (!("r" in value) || !("g" in value) || !("b" in value)) return null;
  const { r, g, b } = value;
  if (typeof r !== "number" || typeof g !== "number" || typeof b !== "number") return null;
  const a = "a" in value && typeof value.a === "number" ? value.a : 1;
  return { r, g, b, a };
}

/** Format a resolved Figma variable value: COLOR as #rrggbb[@alpha], scalars as-is. */
export function formatValue(type: string, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (type === "COLOR") {
    const c = colorOf(value);
    if (c) {
      const ch = (x: number) => Math.max(0, Math.min(255, Math.round(x * 255)));
      const hex = "#" + [ch(c.r), ch(c.g), ch(c.b)].map((x) => x.toString(16).padStart(2, "0")).join("");
      return c.a < 0.999 ? `${hex}@${Math.round(c.a * 1000) / 1000}` : hex;
    }
  }
  if (typeof value === "number") return String(Math.round(value * 10000) / 10000);
  if (typeof value === "boolean" || typeof value === "string") return String(value);
  return JSON.stringify(serialize(value));
}

function aliasIdOf(value: unknown): string | null {
  if (value && typeof value === "object" && "id" in value && typeof value.id === "string") return value.id;
  return null;
}

type FlatBinding = { field: string; index?: number; id: string };

function flattenBound(bound: unknown): FlatBinding[] {
  if (!bound || typeof bound !== "object") return [];
  const out: FlatBinding[] = [];
  for (const [field, value] of Object.entries(bound)) {
    if (!value) continue;
    if (field === "componentProperties" && typeof value === "object" && !Array.isArray(value)) {
      for (const [prop, alias] of Object.entries(value)) {
        const id = aliasIdOf(alias);
        if (id) out.push({ field: `componentProperties.${prop}`, id });
      }
    } else if (Array.isArray(value)) {
      value.forEach((alias, index) => {
        const id = aliasIdOf(alias);
        if (id) out.push({ field, index, id });
      });
    } else {
      const id = aliasIdOf(value);
      if (id) out.push({ field, id });
    }
  }
  return out;
}

function isStringRecord(v: unknown): v is Record<string, string> {
  if (!v || typeof v !== "object") return false;
  return Object.values(v).every((x) => typeof x === "string");
}

type TokenRow = {
  field: string;
  index?: number;
  id: string;
  name?: string;
  collection?: string;
  type?: string;
  value?: string;
  missing?: boolean;
  error?: string;
};

export const getBoundTokens = method(z.object({ nodeId: z.string() }), async ({ nodeId }) => {
  const node = await requireNode(nodeId);
  const V = figma.variables as VariablesApi;
  if (!V) return { nodeId, modes: {}, modeIds: {}, tokens: [] };

  const colCache = new Map<string, VariableCollection | null>();
  const varCache = new Map<string, Variable | null>();
  let indexed = false;
  const indexLocal = async () => {
    if (indexed) return;
    indexed = true;
    try {
      const V2 = V as VariablesApi & { getSubscribedVariables?: () => Variable[] };
      const subscribed = typeof V2.getSubscribedVariables === "function" ? V2.getSubscribedVariables() : [];
      for (const v of subscribed) varCache.set(v.id, v);
      for (const c of await V.getLocalVariableCollectionsAsync()) colCache.set(c.id, c);
      for (const v of await V.getLocalVariablesAsync()) if (!varCache.has(v.id)) varCache.set(v.id, v);
    } catch {}
  };
  const withTimeout = <T>(p: Promise<T | null>, ms: number): Promise<T | null> =>
    Promise.race([p.catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
  const getCol = async (id: string): Promise<VariableCollection | null> => {
    if (!colCache.has(id)) {
      await indexLocal();
      let col = colCache.get(id) ?? null;
      if (!col && !colCache.has(id)) {
        col = await withTimeout(V.getVariableCollectionByIdAsync(id), 1500);
      }
      colCache.set(id, col);
    }
    return colCache.get(id) ?? null;
  };
  const getVar = async (id: string): Promise<Variable | null> => {
    if (!varCache.has(id)) {
      await indexLocal();
      let v = varCache.get(id) ?? null;
      if (!v) v = await withTimeout(V.getVariableByIdAsync(id), 1500);
      varCache.set(id, v);
    }
    return varCache.get(id) ?? null;
  };

  const resolvedModes =
    "resolvedVariableModes" in node && isStringRecord(node.resolvedVariableModes)
      ? node.resolvedVariableModes
      : {};
  const modes: Record<string, string> = {};
  const modeIds: Record<string, string> = {};
  for (const [colId, modeId] of Object.entries(resolvedModes)) {
    const col = await getCol(colId);
    const mode = col?.modes.find((m) => m.modeId === modeId);
    modes[col?.name ?? colId] = mode?.name ?? modeId;
    modeIds[colId] = modeId;
  }

  const rawBound = "boundVariables" in node ? serialize(node.boundVariables) : undefined;
  const tokens: TokenRow[] = [];
  for (const binding of flattenBound(rawBound)) {
    const base: TokenRow = { ...binding };
    const v = await getVar(binding.id);
    if (!v) {
      tokens.push({ ...base, missing: true });
      continue;
    }
    const col = await getCol(v.variableCollectionId);
    let value: unknown;
    let error: string | undefined;
    try {
      if (node.type !== "PAGE" && typeof v.resolveForConsumer === "function") {
        value = v.resolveForConsumer(node).value;
      } else {
        const modeId =
          resolvedModes[v.variableCollectionId] ?? col?.defaultModeId ?? col?.modes[0]?.modeId;
        value = modeId ? v.valuesByMode[modeId] : undefined;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    tokens.push({
      ...base,
      name: v.name,
      collection: col?.name ?? v.variableCollectionId,
      type: v.resolvedType,
      value: formatValue(v.resolvedType, value),
      ...(error ? { error } : {}),
    });
  }
  return { nodeId, modes, modeIds, tokens };
});
