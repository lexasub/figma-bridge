/**
 * Comments tool: read comments on a Figma file through the REST API.
 *
 * The Figma Plugin API has no comment access, so this tool calls
 * GET https://api.figma.com/v1/files/:key/comments from the server, with a
 * personal access token (file_comments:read scope) from FIGMA_TOKEN.
 */

import { z } from "zod";
import { exec } from "../relay-client";
import { defineTool, json } from "./registry";

const API_BASE = "https://api.figma.com";
const TOKEN_ENV = "FIGMA_TOKEN";

const ClientMetaSchema = z
  .object({
    node_id: z.string().optional(),
    node_offset: z.object({ x: z.number(), y: z.number() }).optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    region_height: z.number().optional(),
    region_width: z.number().optional(),
    comment_pin_corner: z.string().optional(),
  })
  .loose();

const UserSchema = z
  .object({
    id: z.string(),
    handle: z.string(),
    img_url: z.string().optional(),
  })
  .loose();

const ReactionSchema = z
  .object({
    user: UserSchema,
    emoji: z.string(),
    created_at: z.string(),
  })
  .loose();

const CommentSchema = z
  .object({
    id: z.string(),
    client_meta: ClientMetaSchema.nullable(),
    file_key: z.string().optional(),
    parent_id: z.string().nullable().optional(),
    user: UserSchema,
    created_at: z.string(),
    resolved_at: z.string().nullable().optional(),
    order_id: z.union([z.string(), z.number()]).nullable().optional(),
    message: z.string(),
    reactions: z.array(ReactionSchema).optional(),
  })
  .loose();
type Comment = z.infer<typeof CommentSchema>;

const CommentsResponseSchema = z.object({ comments: z.array(CommentSchema) }).loose();

const COPY_NAME_RE = /\(copy\)|\bcopy\b|копия/i;

const FileMetaResponseSchema = z
  .object({
    file: z.object({ name: z.string() }).loose(),
  })
  .loose();

const TOKEN_HINT =
  `Set ${TOKEN_ENV} to a Figma personal access token with the file_comments:read scope ` +
  `(Figma Settings > Security > Personal access tokens). Export it in the shell that starts ` +
  `the MCP server, or add it to the server's "env" in the host MCP config.`;

async function currentFileKey(): Promise<string> {
  const key = await exec(`return (async () => (typeof figma.fileKey === "string" ? figma.fileKey : null))()`);
  if (typeof key !== "string" || key.length === 0) {
    throw new Error(
      "figma.fileKey is not available; pass file_key explicitly. " +
        "figma.fileKey requires a private or development plugin with enablePrivatePluginApi in manifest.json.",
    );
  }
  return key;
}

/** File name from GET /v1/files/:key/meta; null if unavailable. */
async function fetchFileName(fileKey: string, token: string): Promise<string | null> {
  try {
    const res = await fetch(`${API_BASE}/v1/files/${encodeURIComponent(fileKey)}/meta`, {
      headers: { "X-Figma-Token": token, Accept: "application/json" },
    });
    if (!res.ok) return null;
    const parsed = FileMetaResponseSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.file.name : null;
  } catch {
    return null;
  }
}

async function fetchComments(fileKey: string, asMd: boolean): Promise<Comment[]> {
  const token = process.env[TOKEN_ENV]?.trim();
  if (!token) throw new Error(`Figma REST API token is missing. ${TOKEN_HINT}`);

  const url = new URL(`${API_BASE}/v1/files/${encodeURIComponent(fileKey)}/comments`);
  if (asMd) url.searchParams.set("as_md", "true");

  const res = await fetch(url, {
    headers: { "X-Figma-Token": token, Accept: "application/json" },
  });
  const body = await res.text().catch(() => "");

  if (!res.ok) {
    if (res.status === 429) {
      const retryAfter = res.headers.get("retry-after");
      const tier = res.headers.get("x-figma-plan-tier");
      const limitType = res.headers.get("x-figma-rate-limit-type");
      const details = [
        retryAfter ? `retry after ${retryAfter}s` : null,
        tier ? `plan tier ${tier}` : null,
        limitType ? `seat limit ${limitType}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      throw new Error(
        `Figma API rate limit hit (429)${details ? `: ${details}` : ""}.${body ? ` Response: ${body.slice(0, 300)}` : ""}`,
      );
    }
    const hint =
      res.status === 403
        ? ` Check that ${TOKEN_ENV} is valid, has the file_comments:read scope, and that the token owner can open this file.`
        : res.status === 404
          ? " Check that file_key is correct."
          : "";
    throw new Error(
      `Figma API GET /v1/files/${fileKey}/comments failed with ${res.status} ${res.statusText}.${hint}` +
        (body ? ` Response: ${body.slice(0, 300)}` : ""),
    );
  }

  const parsed = CommentsResponseSchema.safeParse(JSON.parse(body));
  if (!parsed.success) {
    throw new Error(`Unexpected Figma comments response: ${parsed.error.message}`);
  }
  return parsed.data.comments;
}

/** Keep threads attached to nodeId: matching roots plus their replies. */
function filterByNode(comments: Comment[], nodeId: string): Comment[] {
  const keep = new Set<string>();
  for (const c of comments) {
    if (c.client_meta?.node_id === nodeId) keep.add(c.id);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of comments) {
      if (c.parent_id && keep.has(c.parent_id) && !keep.has(c.id)) {
        keep.add(c.id);
        changed = true;
      }
    }
  }
  return comments.filter((c) => keep.has(c.id));
}

export const getComments = defineTool({
  description:
    "Read comments on a Figma file through the Figma REST API (GET /v1/files/:key/comments). " +
    "The Plugin API does not expose comments, so this needs a personal access token with the file_comments:read scope in " +
    "the FIGMA_TOKEN environment variable. Defaults to the file open in Figma (via figma.fileKey, requires a " +
    "private/development plugin with enablePrivatePluginApi) and returns every comment including replies. " +
    "The open file may be a COPY (its name contains \"(Copy)\", \"copy\" or \"копия\") whose comments are empty while the " +
    "original has comments: the result always includes file_name and, when comments are empty for a copy-named file, a " +
    "warnings[] entry. If the user expects comments from the original, pass the original's file_key instead of relying " +
    "on the default; if the key is unknown, ask the user for the original file URL (https://www.figma.com/design/<file_key>/...). " +
    "Pass node_id to keep only threads attached to one node (filtered locally: the REST API ignores node_id), as_md for " +
    "markdown text where applicable.",
  schema: z.object({
    file_key: z
      .string()
      .optional()
      .describe(
        "Figma file key from the URL https://www.figma.com/design/<file_key>/...; defaults to the file open in Figma " +
          "(which may be a copy — check file_name in the response). For comments on the original file, pass the original's " +
          "file_key or ask the user for its URL.",
      ),
  }),
  annotations: { readOnlyHint: true },
  run: async (args) => {
    const fileKey = args.file_key?.trim() || (await currentFileKey());
    const token = process.env[TOKEN_ENV]?.trim();
    let comments = await fetchComments(fileKey, args.as_md ?? false);
    if (args.node_id) comments = filterByNode(comments, args.node_id);
    const fileName = token ? await fetchFileName(fileKey, token) : null;
    const warnings: string[] = [];
    if (comments.length === 0 && fileName && COPY_NAME_RE.test(fileName)) {
      warnings.push(
        `File "${fileName}" looks like a copy and has no comments. If the user expects comments from the original ` +
          `file, ask them for its URL and pass the original file_key (https://www.figma.com/design/<file_key>/...) ` +
          `to get_comments.`,
      );
    }
    return json({
      file_key: fileKey,
      file_name: fileName,
      comments: comments.map((c) => ({
        id: c.id,
        parent_id: c.parent_id || null,
        message: c.message,
        user: { id: c.user.id, handle: c.user.handle },
        created_at: c.created_at,
        resolved_at: c.resolved_at ?? null,
        order_id: c.order_id ?? null,
        client_meta: c.client_meta ?? null,
        reactions: (c.reactions ?? []).map((r) => ({
          emoji: r.emoji,
          user: r.user.handle,
          created_at: r.created_at,
        })),
      })),
      warnings,
    });
  },
});

export const commentTools = { get_comments: getComments };
