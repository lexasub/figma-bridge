/**
 * Variable tools: design tokens from Figma variable collections (local and
 * subscribed library collections), with alias resolution and node mode context.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve as resolvePath } from "node:path";
import { z } from "zod";
import { callPlugin, exec } from "../relay-client";
import { defineTool, json, text } from "./registry";

const MAX_ALIAS_DEPTH = 12;

const RawCollectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  remote: z.boolean().default(false),
  defaultModeId: z.string(),
  modes: z.array(z.object({ modeId: z.string(), name: z.string() })),
});
type RawCollection = z.infer<typeof RawCollectionSchema>;
type RawMode = RawCollection["modes"][number];

const RawVariableSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  collectionId: z.string(),
  remote: z.boolean().default(false),
  values: z.record(z.string(), z.unknown()),
});
type RawVariable = z.infer<typeof RawVariableSchema>;

const AliasSchema = z.object({ alias: z.string() });
type Alias = z.infer<typeof AliasSchema>;
const ColorSchema = z.object({ r: z.number(), g: z.number(), b: z.number(), a: z.number().optional() });
type Color = z.infer<typeof ColorSchema>;

const isAlias = (v: unknown): v is Alias => AliasSchema.safeParse(v).success;
const colorOf = (v: unknown): (Color & { a: number }) | null => {
  const parsed = ColorSchema.safeParse(v);
  return parsed.success ? { ...parsed.data, a: parsed.data.a ?? 1 } : null;
};

const RawPayloadSchema = z.object({
  collections: z.array(RawCollectionSchema).optional(),
  variables: z.array(RawVariableSchema).optional(),
  nodeModes: z.record(z.string(), z.string()).nullable().optional(),
  nodeMissing: z.boolean().optional(),
  note: z.string().optional(),
});

/** COLOR as #rrggbb[@alpha], FLOAT rounded to 4 decimals, BOOLEAN/STRING as-is. */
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
  if (isAlias(value)) return `alias:${value.alias}`;
  return JSON.stringify(value);
}

/** Run inside the Figma plugin sandbox: gather raw collections, variables and node modes. */
function fetchScript(source: "local" | "remote" | "all", nodeId: string | undefined): string {
  const params = JSON.stringify({ source, nodeId: nodeId ?? null });
  return `return (async () => {
  const params = ${params};
  const V = figma.variables;
  if (!V) return { collections: [], variables: [], note: "figma.variables is not available in this editor" };
  const collections = [];
  const variables = [];
  const seenCols = new Set();
  const seenVars = new Set();
  const addCollection = (c, remote) => {
    if (!c || seenCols.has(c.id)) return false;
    seenCols.add(c.id);
    collections.push({ id: c.id, name: c.name, remote, defaultModeId: c.defaultModeId, modes: (c.modes || []).map((m) => ({ modeId: m.modeId, name: m.name })) });
    return true;
  };
  const rawVar = (v, remote) => {
    const values = {};
    for (const [mid, val] of Object.entries(v.valuesByMode || {})) {
      if (val && typeof val === "object" && val.type === "VARIABLE_ALIAS") values[mid] = { alias: val.id };
      else if (val && typeof val === "object" && "r" in val) values[mid] = { r: val.r, g: val.g, b: val.b, a: typeof val.a === "number" ? val.a : 1 };
      else values[mid] = val;
    }
    return { id: v.id, name: v.name, type: v.resolvedType, collectionId: v.variableCollectionId, remote, values };
  };
  const addVar = (v, remote) => {
    if (!v || seenVars.has(v.id)) return;
    seenVars.add(v.id);
    variables.push(rawVar(v, remote));
  };
  if (params.source !== "remote") {
    try {
      const localCols = await V.getLocalVariableCollectionsAsync();
      const keep = new Set();
      for (const c of localCols) if (addCollection(c, false)) keep.add(c.id);
      const localVars = await V.getLocalVariablesAsync();
      for (const v of localVars) if (keep.has(v.variableCollectionId)) addVar(v, false);
    } catch {}
  }
  if (params.source !== "local") {
    try {
      const sv = typeof V.getSubscribedVariables === "function" ? V.getSubscribedVariables() : [];
      const byCol = new Map();
      for (const item of sv) {
        const colId = item.variableCollectionId;
        if (!colId) continue;
        if (!byCol.has(colId)) byCol.set(colId, []);
        byCol.get(colId).push(item);
      }
      const metaById = new Map();
      await Promise.all([...byCol.keys()].map(async (colId) => {
        const col = await Promise.race([
          V.getVariableCollectionByIdAsync(colId).catch(() => null),
          new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
        ]);
        if (col) metaById.set(colId, col);
      }));
      for (const [colId, items] of byCol) {
        let col = metaById.get(colId);
        if (!col) {
          const modeIds = [...new Set(items.flatMap((it) => Object.keys(it.valuesByMode || {})))];
          col = {
            id: colId,
            name: colId,
            defaultModeId: modeIds[0] || "",
            modes: modeIds.map((modeId) => ({ modeId, name: modeId })),
          };
        }
        if (!addCollection(col, true)) continue;
        for (const item of items) addVar(item, true);
      }
    } catch {}
  }
  let nodeModes = null;
  let nodeMissing = false;
  if (params.nodeId) {
    try {
      const node = await figma.getNodeByIdAsync(params.nodeId);
      if (node && node.resolvedVariableModes) nodeModes = Object.assign({}, node.resolvedVariableModes);
      else nodeMissing = true;
    } catch { nodeMissing = true; }
  }
  return { collections, variables, nodeModes, nodeMissing };
})()`;
}

export const getVariables = defineTool({
  description:
    "Read Figma variables (design tokens) from local and subscribed library collections with alias resolution. " +
    "Returns rows with collection, variable name, resolved type, mode, formatted value (COLOR as #rrggbb[@alpha], FLOAT/BOOLEAN/STRING) and id. " +
    "Pass node_id to resolve modes like that node (resolvedVariableModes); mode_map overrides ({'Theme':'Dark','Color':'Solid'}) by collection name or id. " +
    "Alias chains resolve to 12 levels; unresolved targets show MISSING:<id>, cycles show LOOP:<id>. " +
    "format='tsv' (default) or 'json'; out_file writes the full result to a server-side path and returns a short summary.",
  schema: z.object({
    collection: z.string().optional().describe("Collection name or id (substring, case-insensitive); omit for all"),
    node_id: z.string().optional().describe("Node whose resolvedVariableModes set the mode context"),
    source: z.enum(["local", "remote", "all"]).optional().describe("local collections, subscribed library collections, or all (default)"),
    mode_map: z
      .record(z.string(), z.string())
      .optional()
      .describe("Collection name/id -> mode name or modeId; overrides node context and defaults"),
    resolve: z.boolean().optional().describe("Resolve alias chains; default true. false shows the raw alias at the selected mode"),
    format: z.enum(["tsv", "json"]).optional().describe("Output format, default tsv"),
    out_file: z.string().optional().describe("Write the full result to this file on the server and return a summary"),
  }),
  annotations: { readOnlyHint: true },
  run: async (args) => {
    const source = args.source ?? "all";
    const format = args.format ?? "tsv";
    const resolve = args.resolve ?? true;

    const raw = RawPayloadSchema.parse(await exec(fetchScript(source, args.node_id)));
    const collections = raw.collections ?? [];
    const variables = raw.variables ?? [];
    const colById = new Map(collections.map((c) => [c.id, c]));
    const varsById = new Map(variables.map((v) => [v.id, v]));
    const nodeModes = raw.nodeModes ?? null;
    const q = args.collection?.toLowerCase();
    // Filter by collection only after fetching everything: aliases may target variables of another collection.
    const selectedColIds = new Set(
      collections
        .filter((c) => !q || c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q))
        .map((c) => c.id),
    );
    const selectedCols = collections.filter((c) => selectedColIds.has(c.id));

    const normKey = (k: string) => k.toLowerCase();
    const shortId = (id: string) => (id.includes("/") ? id.slice(id.indexOf("/") + 1) : id);

    const modeMap = new Map<string, string>();
    for (const [k, v] of Object.entries(args.mode_map ?? {})) modeMap.set(normKey(k), v);

    const overrideFor = (col: RawCollection): RawMode | null => {
      for (const key of [normKey(col.id), normKey(shortId(col.id)), normKey(col.name)]) {
        if (!modeMap.has(key)) continue;
        const want = modeMap.get(key)!;
        const byId = col.modes.find((m) => m.modeId === want);
        if (byId) return byId;
        const byName = col.modes.find((m) => m.name.toLowerCase() === want.toLowerCase());
        if (byName) return byName;
      }
      return null;
    };

    const modeFromNode = (col: RawCollection): RawMode | null => {
      if (!nodeModes) return null;
      let modeId = nodeModes[col.id];
      if (!modeId) {
        // node resolvedVariableModes keys are full collection ids; tolerate short ids.
        for (const [k, v] of Object.entries(nodeModes)) if (shortId(k) === shortId(col.id)) modeId = v;
      }
      if (modeId) return col.modes.find((m) => m.modeId === modeId) ?? null;
      // Local and subscribed copies of the same library collection share mode ids.
      for (const id of Object.values(nodeModes)) {
        const same = col.modes.find((m) => m.modeId === id);
        if (same) return same;
      }
      return null;
    };

    const fallbackMode = (col: RawCollection): RawMode | null =>
      col.modes.find((m) => m.modeId === col.defaultModeId) ?? col.modes[0] ?? null;

    const pickRootMode = (col: RawCollection): RawMode | null => {
      const override = overrideFor(col);
      if (override) return override;
      const fromNode = modeFromNode(col);
      if (fromNode) return fromNode;
      return fallbackMode(col);
    };

    const pickTargetMode = (col: RawCollection, sourceCol: RawCollection | undefined, sourceModeId: string): RawMode | null => {
      const override = overrideFor(col);
      if (override) return override;
      const fromNode = modeFromNode(col);
      if (fromNode) return fromNode;
      const sameId = col.modes.find((m) => m.modeId === sourceModeId);
      if (sameId) return sameId;
      const sourceMode = sourceCol?.modes.find((m) => m.modeId === sourceModeId);
      if (sourceMode) {
        const sameName = col.modes.find((m) => m.name.toLowerCase() === sourceMode.name.toLowerCase());
        if (sameName) return sameName;
      }
      return fallbackMode(col);
    };

    const rawValueAt = (v: RawVariable, col: RawCollection | undefined, modeId: string): unknown => {
      if (modeId in v.values) return v.values[modeId];
      if (col && col.defaultModeId in v.values) return v.values[col.defaultModeId];
      const firstKey = Object.keys(v.values)[0];
      return firstKey ? v.values[firstKey] : undefined;
    };

    const resolveValue = (
      varId: string,
      source: { colId: string; modeId: string } | null,
      depth: number,
      path: Set<string>,
    ): unknown => {
      if (depth > MAX_ALIAS_DEPTH || path.has(varId)) return `LOOP:${varId}`;
      const v = varsById.get(varId);
      if (!v) return `MISSING:${varId}`;
      const col = colById.get(v.collectionId) ?? raw.collections?.find((c) => c.id === v.collectionId);
      const sourceCol = source ? colById.get(source.colId) : undefined;
      const mode =
        col && source
          ? pickTargetMode(col, sourceCol, source.modeId)
          : col
            ? pickRootMode(col)
            : null;
      const modeId = mode?.modeId ?? "";
      const val = rawValueAt(v, col, modeId);
      if (isAlias(val)) {
        const next = new Set(path);
        next.add(varId);
        return resolveValue(val.alias, { colId: v.collectionId, modeId }, depth + 1, next);
      }
      return val;
    };

    type Row = {
      collection: string;
      collection_id: string;
      name: string;
      id: string;
      type: string;
      mode: string;
      mode_id: string;
      value: string;
      alias_id?: string;
      remote?: boolean;
    };

    const rows: Row[] = [];
    for (const v of variables) {
      if (!selectedColIds.has(v.collectionId)) continue;
      const col = colById.get(v.collectionId);
      const mode = col ? pickRootMode(col) : null;
      const modeId = mode?.modeId ?? "";
      const rawVal = col ? rawValueAt(v, col, modeId) : undefined;
      let value: string;
      let aliasId: string | undefined;
      if (resolve) {
        value = formatValue(v.type, resolveValue(v.id, null, 0, new Set()));
      } else if (isAlias(rawVal)) {
        aliasId = rawVal.alias;
        const target = varsById.get(rawVal.alias);
        value = `alias:${target?.name ?? rawVal.alias}`;
      } else {
        value = formatValue(v.type, rawVal);
      }
      rows.push({
        collection: col?.name ?? v.collectionId,
        collection_id: v.collectionId,
        name: v.name,
        id: v.id,
        type: v.type,
        mode: mode?.name ?? "",
        mode_id: modeId,
        value,
        ...(aliasId ? { alias_id: aliasId } : {}),
        ...(v.remote ? { remote: true } : {}),
      });
    }

    if (raw.note) rows.push({
      collection: "",
      collection_id: "",
      name: "",
      id: "",
      type: "",
      mode: "",
      mode_id: "",
      value: raw.note,
    });

    rows.sort((a, b) =>
      a.collection.localeCompare(b.collection) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );

    const sanitize = (s: string) => s.replace(/[\t\r\n]+/g, " ");
    const tsvLines = [
      "collection\tname\ttype\tmode\tvalue\tid",
      ...rows.map((r) =>
        [r.collection, r.name, r.type, r.mode, r.value, r.id].map(sanitize).join("\t"),
      ),
    ];

    const rendered = format === "json" ? JSON.stringify(rows, null, 2) + "\n" : tsvLines.join("\n") + "\n";

    if (args.out_file) {
      const path = resolvePath(args.out_file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, rendered, "utf8");
      const bytes = Buffer.byteLength(rendered, "utf8");
      const sample = format === "json" ? rows.slice(0, 3) : tsvLines.slice(0, 4);
      return json({
        path,
        bytes,
        count: rows.length,
        collections: selectedCols.map((c) => ({ name: c.name, id: c.id, modes: c.modes.map((m) => m.name), remote: c.remote })),
        ...(raw.nodeMissing ? { note: `node ${args.node_id} not found` } : {}),
        sample,
      });
    }

    if (format === "json") return json(rows);
    return text(rendered);
  },
});

/** Resolve a node's boundVariables to token names and resolved values via the plugin. */
export async function boundTokens(nodeId: string): Promise<unknown> {
  return callPlugin("get_bound_tokens", { nodeId });
}
