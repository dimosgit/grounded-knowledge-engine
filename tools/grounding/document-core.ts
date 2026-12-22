import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CandidateFile,
  Frontmatter,
  DocumentSnapshotEntry,
  DocumentSnapshot,
} from "./types.js";
import {
  frontmatterList,
  parseFrontmatter as parseSharedFrontmatter,
} from "../../packages/contracts/src/frontmatter.js";
import { DEFAULT_DOMAIN_PROFILE } from "../workspaces/domain-profile.js";
import { authorizeWorkspaceRead } from "../workspaces/path-policy.js";
import type { DomainProfile, WorkspaceContext } from "../workspaces/types.js";

const SKIP_DIRECTORIES = new Set([
  ".git",
  ".gke",
  ".obsidian",
  ".trash",
  "node_modules",
  "dist",
  "content",
  ".cache",
]);

export interface ParsedFrontmatter {
  frontmatter: Frontmatter;
  body: string;
  /** Number of file lines before the body, so body line N is file line N + offset. */
  bodyLineOffset: number;
}

export async function gatherCandidateFiles(
  repoRoot: string,
  scanRoots: string[],
  workspace?: WorkspaceContext,
): Promise<CandidateFile[]> {
  const candidates: CandidateFile[] = [];
  for (const root of scanRoots) {
    if (isOperationalStatePath(root)) continue;
    const absRoot = path.resolve(repoRoot, root);
    let stat;
    try {
      stat = await fs.stat(absRoot);
    } catch {
      continue;
    }
    if (workspace) await authorizeWorkspaceRead(workspace, absRoot);
    if (stat.isDirectory()) {
      await walk(absRoot, repoRoot, candidates, workspace);
      continue;
    }
    const relPath = toPosix(path.relative(repoRoot, absRoot));
    if (isOperationalStatePath(relPath)) continue;
    if (!isSearchableTextFile(relPath)) continue;
    candidates.push({ absPath: absRoot, relPath, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return candidates;
}

/** The shared filesystem-to-document boundary for every retrieval backend. */
export async function readDocumentEntries(
  files: CandidateFile[],
  workspace?: WorkspaceContext,
  domain: DomainProfile = DEFAULT_DOMAIN_PROFILE,
): Promise<DocumentSnapshotEntry[]> {
  const entries: DocumentSnapshotEntry[] = [];
  for (const file of files) {
    let raw: string;
    try {
      if (workspace) await authorizeWorkspaceRead(workspace, file.absPath);
      raw = await fs.readFile(file.absPath, "utf8");
    } catch {
      continue;
    }
    entries.push(markdownEntry(file, raw, entries.length, domain));
  }
  return entries;
}

export function markdownEntry(
  file: CandidateFile,
  raw: string,
  id: number,
  domain: DomainProfile = DEFAULT_DOMAIN_PROFILE,
): DocumentSnapshotEntry {
  const { body, frontmatter, bodyLineOffset } = file.relPath.endsWith(".md")
    ? parseFrontmatter(raw)
    : { body: raw, frontmatter: {}, bodyLineOffset: 0 };
  return {
    file,
    raw,
    document: {
      id,
      relPath: file.relPath,
      body,
      bodyLineOffset,
      frontmatter,
      title: getDocumentTitle(body, file.relPath, frontmatter),
      aliases: frontmatterList(frontmatter.aliases),
      track: inferTrack(file.relPath, frontmatter, domain),
      module: normalizeScalar(frontmatter.module),
      sourceKind: inferSourceKind(file.relPath, domain),
      isArchive: file.relPath.startsWith("kb/archive/"),
    },
  };
}

export async function loadDocumentSnapshot(
  repoRoot: string,
  scanRoots: string[],
  workspace?: WorkspaceContext,
  domain?: DomainProfile,
): Promise<DocumentSnapshot> {
  const files = await gatherCandidateFiles(repoRoot, scanRoots, workspace);
  return { files, entries: await readDocumentEntries(files, workspace, domain) };
}

export function buildManifestHash(files: CandidateFile[]): string {
  const hash = crypto.createHash("sha1");
  for (const file of files) {
    hash.update(`${file.relPath}:${file.size}:${Math.floor(file.mtimeMs)}\n`);
  }
  return hash.digest("hex");
}

export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const parsed = parseSharedFrontmatter(raw);
  return {
    frontmatter: parsed.frontmatter,
    body: parsed.body,
    bodyLineOffset: parsed.bodyStartLine - 1,
  };
}

/** "Deal Desk ##" is "Deal Desk", but "C#" stays. No regular expression: it was slow on long runs of spaces. */
function withoutClosingHashes(heading: string): string {
  let end = heading.length;
  while (end > 0 && heading[end - 1] === "#") end -= 1;
  if (end === heading.length) return heading;
  return end === 0 || /\s/.test(heading[end - 1]!) ? heading.slice(0, end).trimEnd() : heading;
}

/**
 * A note's name: its `title` field, else the top-level heading it starts with, else
 * its only one, else its file name. Several headings further down are sections, and
 * a "#" line inside a code block is a comment; neither names the note.
 */
export function getDocumentTitle(
  body: string,
  relPath: string,
  frontmatter: Record<string, unknown> = {},
): string {
  const named = typeof frontmatter.title === "string" ? frontmatter.title.trim() : "";
  if (named) return named;
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim());
  if (/^=+[ \t]*$/.test(lines[start + 1] ?? "") && lines[start]) return lines[start].trim();
  const headings = new Set<string>();
  let fence = "";
  for (const [index, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (!fence) fence = marker;
    else if (marker.startsWith(fence) && line.trim() === marker) fence = "";
    if (fence || marker || !/^#[ \t]/.test(line)) continue;
    const heading = withoutClosingHashes(line.slice(1).trim());
    if (!heading) continue;
    if (index === start) return heading;
    headings.add(heading);
  }
  if (headings.size === 1) return [...headings][0]!;
  return path.basename(relPath, path.extname(relPath));
}

export function inferSourceKind(
  relPath: string,
  domain: DomainProfile = DEFAULT_DOMAIN_PROFILE,
): string {
  for (const mapping of domain.pathMappings) {
    if (mapping.sourceKind && relPath.startsWith(mapping.prefix)) return mapping.sourceKind;
  }
  if (relPath.startsWith("kb/topics/")) return "kb-topic";
  if (relPath.startsWith("kb/terms/")) return "kb-term";
  if (relPath.startsWith("kb/modules/")) return "kb-module";
  if (relPath.startsWith("kb/digests/")) return "kb-digest";
  if (relPath.startsWith("kb/clients/")) return "kb-client";
  return "doc";
}

export function inferTrack(
  relPath: string,
  frontmatter: Frontmatter,
  domain: DomainProfile = DEFAULT_DOMAIN_PROFILE,
): string {
  const explicit = normalizeScalar(frontmatter.track);
  if (explicit) return explicit;
  for (const mapping of domain.pathMappings) {
    if (mapping.track && relPath.startsWith(mapping.prefix)) return mapping.track;
  }
  return "";
}

export function normalizeScanRoots(value: string[] | string, fallback: string[]): string[] {
  if (Array.isArray(value)) return value.map((part) => `${part}`.trim()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
  }
  return fallback;
}

export function isSearchableTextFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".txt");
}

export function isOperationalStatePath(relPath: string): boolean {
  return toPosix(relPath)
    .split("/")
    .some((segment) => segment.toLowerCase() === ".gke");
}

export function normalizeScalar(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^['"]|['"]$/g, "");
}

export function parsePositiveInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw =
    typeof value === "string" || typeof value === "number"
      ? Number.parseInt(`${value}`, 10)
      : Number.NaN;
  let output = Number.isFinite(raw) ? raw : fallback;
  if (Number.isFinite(min)) output = Math.max(min, output);
  if (Number.isFinite(max)) output = Math.min(max, output);
  return output;
}

export function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

async function walk(
  dir: string,
  repoRoot: string,
  out: CandidateFile[],
  workspace?: WorkspaceContext,
): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const directories: string[] = [];
  const files: Array<{ absPath: string; relPath: string }> = [];
  for (const entry of entries) {
    const absPath = path.join(dir, entry.name);
    const relPath = toPosix(path.relative(repoRoot, absPath));
    if (isOperationalStatePath(relPath)) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) directories.push(absPath);
      continue;
    }
    if (entry.isFile() && isSearchableTextFile(relPath)) files.push({ absPath, relPath });
  }
  // Stat a folder's files concurrently: one await per file made the periodic
  // index re-check grow with the file count. Callers sort the result.
  const stated = await Promise.all(
    files.map(async ({ absPath, relPath }): Promise<CandidateFile | null> => {
      let stat;
      try {
        stat = await fs.stat(absPath);
      } catch {
        return null;
      }
      if (workspace) await authorizeWorkspaceRead(workspace, absPath);
      return { absPath, relPath, size: stat.size, mtimeMs: stat.mtimeMs };
    }),
  );
  for (const file of stated) if (file) out.push(file);
  for (const absPath of directories) {
    if (workspace) await authorizeWorkspaceRead(workspace, absPath);
    await walk(absPath, repoRoot, out, workspace);
  }
}
