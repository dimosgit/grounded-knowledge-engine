import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

// Two-way sync between a team connector and an Obsidian vault, for one member.
//
// Pull: every active team note is written into the vault and kept current.
// Push: a changed team note, or a new note the member marked for sharing,
// becomes a share preview, and its review page opens in the member's browser.
// Nothing reaches the team until the member approves the exact text there.
// Other vault notes are never read for sharing and never sent to the server. The sync only uses the member's
// own MCP bearer, so it can do exactly what that member's assistant can do.

const STATE = ".gke-team-sync.json";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

export interface TeamNote {
  id: string;
  title: string;
  contributor: string;
  date: string;
  digest: string;
  path: string;
}

interface Tracked {
  id: string;
  digest: string;
  /** Hash of the vault file as this sync last wrote it. */
  written: string;
  contributor: string;
  /** Hash of the file as proposed, while an approved share awaits its pull. */
  proposed?: string;
}
interface Proposal {
  preview: string;
  file: string;
  hash: string;
  replaces?: string;
}
interface State {
  files: Record<string, Tracked>;
  pending: Proposal[];
  /** Vault edits a member cancelled or the team refused, by content hash. */
  declined: Record<string, string>;
  ignored: string[];
}

export interface SyncReport {
  written: string[];
  removed: string[];
  proposed: { file: string; reviewUrl: string }[];
  shared: string[];
  declined: { file: string; state: string }[];
  conflicts: string[];
}

export interface SyncOptions {
  vault: string;
  url: string;
  bearer: string;
  open?: (url: string) => void;
  request?: typeof fetch;
  /**
   * Wait until a vault file has been unchanged this long before proposing it,
   * so Obsidian's save-as-you-type never opens a review mid-sentence.
   * Default 60 s.
   */
  settleMs?: number;
  now?: () => number;
  /**
   * Vault-relative folder whose new notes may be proposed, for example "team".
   * Without it, a new note is proposed only when its frontmatter says
   * `share: true`. Team notes the sync wrote may always be edited and proposed.
   */
  shareFolder?: string;
}

/** True when a vault file the team does not know yet may be proposed. */
export function markedForSharing(file: string, text: string, shareFolder?: string) {
  if (shareFolder && file.startsWith(shareFolder + "/")) return true;
  return frontmatter(text.replace(/\r\n?/g, "\n")).fields.share?.toLowerCase() === "true";
}

function frontmatter(text: string) {
  if (!text.startsWith("---\n")) return { fields: {} as Record<string, string>, body: text };
  const end = text.indexOf("\n---", 4);
  if (end < 0) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  for (const line of text.slice(4, end).split("\n")) {
    const match = /^([\w-]+):\s*(.*)$/.exec(line);
    if (match) fields[match[1]] = match[2].trim();
  }
  const after = text.indexOf("\n", end + 4);
  return { fields, body: after < 0 ? "" : text.slice(after + 1) };
}

/** Title and draft from a vault file, in the shape a share preview expects. */
export function draftFromFile(file: string, text: string) {
  const { body } = frontmatter(text.replace(/\r\n?/g, "\n"));
  const lines = body.split("\n");
  const at = lines.findIndex((line) => line.trim() !== "");
  let title = "";
  if (at >= 0 && /^#\s+/.test(lines[at])) {
    title = lines[at].replace(/^#\s+/, "");
    lines.splice(at, 1);
  }
  title = (title || path.basename(file, ".md")).replace(/\s+/g, " ").trim().slice(0, 120);
  return { title, draft: lines.join("\n").trim() };
}

/**
 * A vault-relative path with "/" separators and ordinary names only: no "..",
 * ".", empty or hidden parts, no backslashes, drive letters or characters that
 * Windows refuses. Returns false for anything else.
 */
function isLink(file: string) {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

export function safeRelative(file: string) {
  const parts = file.split("/");
  return (
    parts.length <= 8 &&
    parts.every(
      (part) =>
        part.length > 0 &&
        part.length <= 120 &&
        !part.startsWith(".") &&
        !/[. ]$/.test(part) &&
        !/[\\:*?"<>|]/.test(part) &&
        !hasControl(part),
    )
  );
}

function hasControl(text: string) {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 32) return true;
  return false;
}

function safeName(title: string) {
  const name = title
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/[\s\S]/g, (char) => (hasControl(char) ? " " : char))
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .slice(0, 100)
    .replace(/[.\s]+$/, "");
  return name || "Untitled";
}

export class ObsidianSync {
  private readonly request: typeof fetch;
  private member = "";
  private rpcId = 0;
  constructor(readonly options: SyncOptions) {
    this.request = options.request ?? fetch;
    if (options.shareFolder !== undefined && !safeRelative(options.shareFolder))
      throw new Error("The share folder must be a plain folder inside the vault.");
    mkdirSync(options.vault, { recursive: true });
  }

  private async call(name: string, args: Record<string, unknown>) {
    const response = await this.request(this.options.url + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + this.options.bearer,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++this.rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 401) throw new Error("The team connector refused the bearer.");
    if (!response.ok) throw new Error("The team connector is unavailable.");
    const data = (await response.json()) as {
      result?: { isError?: boolean; structuredContent?: unknown };
    };
    if (!data.result || data.result.isError) return null;
    return data.result.structuredContent as Record<string, unknown>;
  }

  private load(): State {
    const file = path.join(this.options.vault, STATE);
    if (!existsSync(file)) return { files: {}, pending: [], declined: {}, ignored: [] };
    return JSON.parse(readFileSync(file, "utf8")) as State;
  }
  private save(state: State) {
    const file = path.join(this.options.vault, STATE);
    writeFileSync(file + ".tmp", JSON.stringify(state, null, 2));
    renameSync(file + ".tmp", file);
  }
  // Every vault path is checked here, so no state entry, note text or server
  // reply can make the sync write or delete outside the vault.
  private abs(file: string) {
    const root = realpathSync(path.resolve(this.options.vault));
    const parts = file.split("/");
    const full = path.resolve(root, ...parts);
    if (!safeRelative(file) || !full.startsWith(root + path.sep))
      throw new Error("Refused a path outside the vault.");
    // A symlinked folder or file inside the vault could point outside it, and
    // a colleague's note can choose its folder. Never write or delete through one.
    let at = root;
    for (const part of parts) {
      at = path.join(at, part);
      if (!existsSync(at) && !isLink(at)) break;
      if (isLink(at)) throw new Error("Refused a path through a symlink in the vault.");
    }
    return full;
  }
  private write(file: string, text: string) {
    mkdirSync(path.dirname(this.abs(file)), { recursive: true });
    writeFileSync(this.abs(file), text);
    return sha(text);
  }

  async notes() {
    const notes: TeamNote[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.call("team_recent", { limit: 25, ...(cursor ? { cursor } : {}) });
      if (!page) throw new Error("Could not list team notes.");
      notes.push(...(page.notes as TeamNote[]));
      cursor = (page.cursor as string | null) ?? undefined;
    } while (cursor);
    return notes;
  }

  async text(note: TeamNote) {
    const lines: string[] = [];
    for (let line = 1; ;) {
      const page = await this.call("team_read", { id: note.id, digest: note.digest, line });
      if (!page || typeof page.excerpt !== "string") {
        if (line === 1) return null;
        break;
      }
      lines.push(page.excerpt);
      const end = page.endLine as number;
      if (end - line + 1 < 20) break;
      line = end + 1;
    }
    return lines.join("\n") + "\n";
  }

  private render(note: TeamNote, markdown: string) {
    return (
      "---\nteam_note: " +
      note.id +
      "\ncontributor: " +
      note.contributor +
      "\ndate: " +
      note.date.slice(0, 10) +
      "\n---\n" +
      markdown
    );
  }

  /**
   * Imported notes go back to their original folder; others by title. The
   * origin is note text any contributor can write, so it is only read from the
   * line import puts it on and only used when it is a plain relative path.
   */
  private placeFor(note: TeamNote, markdown: string, taken: Set<string>) {
    const origin = /^_Imported from `([^`]+\.md)`/.exec(markdown.split("\n")[2] ?? "")?.[1];
    const base =
      origin && safeRelative(origin)
        ? origin.replace(/\.md$/, "")
        : "notes/" + safeName(note.title);
    let candidate = base + ".md";
    for (let n = 2; taken.has(candidate) || existsSync(this.abs(candidate)); n++)
      candidate = base + " (" + n + ").md";
    return candidate;
  }

  private vaultFiles() {
    const files: string[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const rel = prefix + entry.name;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), rel + "/");
        else if (entry.isFile() && entry.name.endsWith(".md") && safeRelative(rel)) files.push(rel);
      }
    };
    walk(this.options.vault, "");
    return files.sort();
  }

  async tick(): Promise<SyncReport> {
    const report: SyncReport = {
      written: [],
      removed: [],
      proposed: [],
      shared: [],
      declined: [],
      conflicts: [],
    };
    const health = await this.request(this.options.url + "/health", {
      headers: { authorization: "Bearer " + this.options.bearer },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!health.ok) throw new Error("The team connector refused the bearer or is unavailable.");
    const info = (await health.json()) as { member?: string; role?: string; paused?: boolean };
    this.member = info.member ?? "";
    const state = this.load();

    // 1. Settle proposals: approved ones take over the vault file.
    for (const proposal of [...state.pending]) {
      const status = await this.call("team_share_status", { id: proposal.preview });
      const value = String(status?.state ?? "unknown");
      if (["awaiting_approval", "pending", "saved_indexing"].includes(value)) continue;
      state.pending = state.pending.filter((p) => p !== proposal);
      if (value === "searchable" || value === "saved") {
        const prior = state.files[proposal.file];
        state.files[proposal.file] = {
          id: proposal.preview,
          digest: "",
          written: prior?.written ?? "",
          contributor: this.member,
          proposed: proposal.hash,
        };
        report.shared.push(proposal.file);
      } else {
        state.declined[proposal.file] = proposal.hash;
        report.declined.push({ file: proposal.file, state: value });
      }
    }

    // 2. Pull the team's active notes.
    const notes = await this.notes();
    const byId = new Map(notes.map((note) => [note.id, note]));
    // Withdrawn or superseded notes leave the vault first, unless edited
    // locally, so a replacement can take over the same file name.
    for (const [file, tracked] of Object.entries(state.files)) {
      if (byId.has(tracked.id) || state.pending.some((p) => p.file === file)) continue;
      if (tracked.digest === "") continue;
      const exists = existsSync(this.abs(file));
      if (exists && sha(readFileSync(this.abs(file), "utf8")) !== tracked.written) continue;
      if (exists) rmSync(this.abs(file));
      delete state.files[file];
      report.removed.push(file);
    }
    const fileOf = new Map(Object.entries(state.files).map(([file, t]) => [t.id, file]));
    const taken = new Set(Object.keys(state.files));
    for (const note of notes) {
      const file = fileOf.get(note.id);
      const tracked = file ? state.files[file] : undefined;
      if (tracked && tracked.digest === note.digest && existsSync(this.abs(file!))) continue;
      const markdown = await this.text(note);
      if (markdown === null) continue;
      const text = this.render(note, markdown);
      if (!file) {
        const place = this.placeFor(note, markdown, taken);
        taken.add(place);
        state.files[place] = {
          id: note.id,
          digest: note.digest,
          written: this.write(place, text),
          contributor: note.contributor,
        };
        report.written.push(place);
        continue;
      }
      const current = existsSync(this.abs(file)) ? sha(readFileSync(this.abs(file), "utf8")) : "";
      const editedLocally =
        current !== "" && current !== tracked!.written && tracked!.written !== "";
      if (tracked!.digest === "" && current !== "" && current !== tracked!.proposed) {
        // Edited again after this share was proposed: keep the newer text,
        // which the push step below proposes as the next replacement.
        state.files[file] = {
          id: note.id,
          digest: note.digest,
          written: tracked!.proposed ?? tracked!.written,
          contributor: note.contributor,
        };
        continue;
      }
      const approvedHere = tracked!.digest === "" && tracked!.id === note.id;
      if (editedLocally && !approvedHere) {
        // Keep the member's unshared edit; put the team's newer text beside it.
        // Never overwrite a file of the member's own with that name: only a copy
        // this sync wrote before (kept in ignored) may be replaced.
        let copy = file.replace(/\.md$/, " (team version).md");
        for (let n = 2; existsSync(this.abs(copy)) && !state.ignored.includes(copy); n++)
          copy = file.replace(/\.md$/, " (team version " + n + ").md");
        this.write(copy, text);
        if (!state.ignored.includes(copy)) state.ignored.push(copy);
        report.conflicts.push(copy);
        state.files[file] = { ...tracked!, digest: note.digest };
        continue;
      }
      state.files[file] = {
        id: note.id,
        digest: note.digest,
        written: this.write(file, text),
        contributor: note.contributor,
      };
      report.written.push(file);
    }
    // 3. Push: new or changed vault files become previews for approval.
    if (info.role === "contributor" && !info.paused) {
      for (const file of this.vaultFiles()) {
        if (state.ignored.includes(file) || state.pending.some((p) => p.file === file)) continue;
        const settle = this.options.settleMs ?? 60000;
        const now = (this.options.now ?? Date.now)();
        if (settle > 0 && now - statSync(this.abs(file)).mtimeMs < settle) continue;
        const text = readFileSync(this.abs(file), "utf8");
        const hash = sha(text);
        const tracked = state.files[file];
        if (tracked && (tracked.written === hash || tracked.digest === "")) continue;
        if (!tracked && !markedForSharing(file, text, this.options.shareFolder)) continue;
        if (state.declined[file] === hash) continue;
        const { title, draft } = draftFromFile(file, text);
        if (!draft) continue;
        const own = tracked && tracked.contributor === this.member;
        const args: Record<string, unknown> = {
          title: tracked && !own ? (title + " (revised)").slice(0, 120) : title,
          draft,
        };
        if (own) args.replaces = tracked.id;
        const preview = await this.call("team_share_preview", args);
        if (!preview) {
          state.declined[file] = hash;
          report.declined.push({ file, state: "refused by team policy" });
          continue;
        }
        const reviewUrl = String(preview.reviewUrl);
        state.pending.push({
          preview: String(preview.id),
          file,
          hash,
          ...(own ? { replaces: tracked.id } : {}),
        });
        report.proposed.push({ file, reviewUrl });
        // Only ever open this connector's own review pages.
        if (reviewUrl.startsWith(this.options.url + "/review/")) this.options.open?.(reviewUrl);
      }
    }
    this.save(state);
    return report;
  }
}
