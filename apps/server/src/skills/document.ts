import { Document, isMap, isScalar, parseDocument, type Pair } from "yaml";

const MAX_FRONTMATTER_BYTES = 16 * 1024;
const MAX_SKILL_ID_CHARS = 64;
const MAX_SKILL_ID_BYTES = 255;
const MANAGED_FRONTMATTER_KEYS = new Set(["name", "description", "category", "disabled"]);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class SkillEncodingError extends Error {
  constructor(message = "SKILL.md is not valid UTF-8.") {
    super(message);
    this.name = "SkillEncodingError";
  }
}

export function decodeSkillUtf8(buf: Uint8Array): string {
  try {
    return STRICT_UTF8_DECODER.decode(buf);
  } catch {
    throw new SkillEncodingError();
  }
}

export function slugifySkillId(input: string): string {
  const cleaned = input
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  let out = "";
  let chars = 0;
  let bytes = 0;
  for (const ch of cleaned) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (chars >= MAX_SKILL_ID_CHARS || bytes + chBytes > MAX_SKILL_ID_BYTES) break;
    out += ch;
    chars++;
    bytes += chBytes;
  }
  return out.replace(/^-+|-+$/g, "") || "custom-skill";
}

export interface ParsedSkillFrontmatter {
  name: string;
  description: string;
  category: string;
  disabled: boolean;
  body: string;
  frontmatterError?: string;
}

export interface ParsedSkillDocument extends ParsedSkillFrontmatter {
  hasFrontmatter: boolean;
}

export interface SkillDocumentPatch {
  name?: string;
  description?: string;
  category?: string;
  enabled?: boolean;
  body?: string;
}

type Metadata = Pick<ParsedSkillDocument, "name" | "description" | "category" | "disabled">;
export type UpdateSkillDocumentResult = (Metadata & { markdown: string; body: string }) | { error: string };
const MAX_YAML_ERROR = "YAML frontmatter exceeds 16 KiB";

// Treat YAML as a document, never expand aliases into an object graph. Keep
// the original header verbatim for edits that only change the Markdown body.
function inspect(raw: string, id: string) {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = raw.slice(bom.length);
  const open = /^---(\r?\n)/.exec(text);
  const eol = open?.[1] ?? (text.includes("\r\n") ? "\r\n" : "\n");
  const rest = open ? text.slice(open[0].length) : text;
  const closer = open && /^---(?:\r?\n|$)/m.exec(rest);
  const start = closer ? closer.index + closer[0].length : 0;
  const gap = closer ? /^\r?\n/.exec(rest.slice(start))?.[0] ?? "" : "";
  const body = open && !closer ? "" : rest.slice(start + gap.length);
  const yaml = closer ? rest.slice(0, closer.index) : "";
  const doc: Document = yaml && Buffer.byteLength(yaml) <= MAX_FRONTMATTER_BYTES
    ? parseDocument(yaml, { prettyErrors: false, uniqueKeys: true, schema: "core" }) : new Document({});
  const fields = new Map<string, Pair>();
  const meta: Metadata = { name: id, description: "", category: "Custom", disabled: false };
  function validate(): string | undefined {
    if (open && !closer) return "Unclosed YAML frontmatter";
    if (Buffer.byteLength(yaml) > MAX_FRONTMATTER_BYTES) return MAX_YAML_ERROR;
    if (doc.errors.length) return "Invalid YAML frontmatter";
    if (!doc.contents) return;
    if (!isMap(doc.contents)) return "YAML frontmatter must be a mapping";
    for (const pair of doc.contents.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string") continue;
      const key = pair.key.value.toLowerCase();
      if (!MANAGED_FRONTMATTER_KEYS.has(key)) continue;
      if (fields.has(key)) return "Duplicate YAML frontmatter key " + key;
      fields.set(key, pair);
      if (!pair.value) continue;
      if (!isScalar(pair.value)) return "Invalid scalar field " + key;
      const value = pair.value.value;
      if (value == null) continue;
      if (key === "disabled") {
        if (!/^(true|false)$/i.test(String(value))) return "Invalid disabled flag";
        meta.disabled = String(value).toLowerCase() === "true";
      } else {
        if (typeof value !== "string") return "Expected text in " + key;
        if (value || key === "description") meta[key as Exclude<keyof Metadata, "disabled">] = value;
      }
    }
  }
  const frontmatterError = validate();
  const parsed: ParsedSkillDocument = { ...meta, body, hasFrontmatter: !!open,
    ...(frontmatterError && { frontmatterError, description: "" }) };
  return { doc, fields, parsed, eol, bom, gap, header: raw.slice(0, raw.length - body.length) };
}

export function parseSkillDocument(raw: string, id: string): ParsedSkillDocument {
  return inspect(raw, id).parsed;
}

export function parseSkillFrontmatter(raw: string, id: string): ParsedSkillFrontmatter {
  const { name, description, category, disabled, body, frontmatterError } = parseSkillDocument(raw, id);
  const summary = description || (!frontmatterError && body.split(/\r?\n/).map(line => line.trim())
    .find(line => line && !line.startsWith("#") && !line.startsWith("```"))?.slice(0, 240)) || "";
  return { name: name.slice(0, 80), description: summary.slice(0, 500), category: category.slice(0, 40),
    disabled, body, ...(frontmatterError && { frontmatterError }) };
}

function render(doc: Document, eol: string) {
  const yaml = doc.toString({ lineWidth: 0 }).replace(/\n/g, eol);
  if (Buffer.byteLength(yaml) > MAX_FRONTMATTER_BYTES) throw new Error(MAX_YAML_ERROR);
  return "---" + eol + yaml + "---" + eol;
}

export function formatSkillMarkdown({ name, description, category, disabled, body }:
  Omit<Metadata, "disabled"> & { disabled?: boolean; body: string }): string {
  const doc = new Document({ name, description: description.replace(/\r\n/g, "\n"),
    category: category || "Custom", ...(disabled && { disabled: true }) });
  return render(doc, "\n") + "\n" + body + (body && !body.endsWith("\n") ? "\n" : "");
}

export function updateSkillDocument(raw: string, id: string, patch: SkillDocumentPatch): UpdateSkillDocumentResult {
  const { parsed, fields, doc, header, eol, bom, gap } = inspect(raw, id);
  if (parsed.frontmatterError) return { error: parsed.frontmatterError };
  let changed = false;
  for (const [key, value] of Object.entries({
    name: patch.name, category: patch.category, description: patch.description?.replace(/\r\n/g, "\n"),
    disabled: patch.enabled === undefined ? undefined : !patch.enabled,
  })) {
    if (value === undefined || value === parsed[key as keyof Metadata]) continue;
    changed = true;
    if (!doc.contents) doc.contents = doc.createNode({});
    const pair = fields.get(key);
    const name = pair && isScalar(pair.key) ? pair.key.value : key;
    const node = pair && isScalar(pair.value) ? pair.value : undefined;
    const commented = node?.comment || node?.commentBefore || (pair && isScalar(pair.key) && (pair.key.comment || pair.key.commentBefore));
    if (value === false && !commented) doc.delete(name);
    else if (node) node.value = value;
    else doc.set(name, value);
  }
  const body = patch.body === undefined ? parsed.body : patch.body.replace(/\r?\n/g, eol);
  let next = header;
  if (changed) {
    try {
      next = bom + render(doc, eol) + (parsed.hasFrontmatter ? gap : body ? eol : "");
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Cannot update YAML" };
    }
  } else if (parsed.hasFrontmatter && body && !header.endsWith("\n")) next += eol;
  const markdown = next + body;
  const result = parseSkillDocument(markdown, id);
  if (result.frontmatterError) return { error: result.frontmatterError };
  return { markdown, name: result.name, description: result.description, category: result.category,
    body: result.body, disabled: result.disabled };
}
