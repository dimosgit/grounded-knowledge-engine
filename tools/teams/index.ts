import { answerGrounded, openMarkdownSnapshot } from "../grounding/index.js";
import { formatAnswerEvidence } from "../../packages/contracts/src/grounding.js";
import { digest, notePath, NoteRepository } from "./git.js";
import { type Actor, check, Store } from "./store.js";

export interface Note {
  id: string;
  markdown: string;
  contributor: string;
  date: string;
  digest: string;
  title: string;
  path: string;
  replaces: string | null;
}

export class Snapshot {
  readers = 0;
  retired = false;
  readonly index;
  readonly paths;
  readonly ids;
  constructor(
    readonly revision: string,
    readonly notes: Note[],
    readonly epoch: number,
    public verified: number,
  ) {
    this.paths = new Map(notes.map((n) => [n.path, n]));
    this.ids = new Map(notes.map((n) => [n.id, n]));
    this.index = openMarkdownSnapshot(notes);
  }
  release() {
    if (this.retired && this.readers === 0) this.index.close();
  }
  async answer(question: string) {
    const r = this.index.retriever;
    const result = await answerGrounded(
      { question, responseMode: "curate", strict: true, backend: "sqlite", singleSource: true },
      {
        search: async (args) => ({ ...r.search(args), backend: "sqlite" }),
        listDocuments: async (paths) =>
          paths && r.getDocumentsByPath ? r.getDocumentsByPath(paths) : r.getDocuments(),
        passageText: (hit) => r.getPassageText?.(hit) ?? "",
        containsTerm: (term) => r.containsTerm!(term),
      },
    );
    // Distinct active notes with the same title are ambiguous. Explicit
    // replacements are already filtered out. Never infer precedence by date.
    const first = this.paths.get(result.citations[0]?.path);
    const alternatives = first
      ? this.notes.filter(
          (n) => n.title.toLowerCase() === first.title.toLowerCase() && n.digest !== first.digest,
        )
      : [];
    const ambiguous = alternatives.length > 0;
    const refs = ambiguous
      ? [result.citations[0], ...alternatives.slice(0, 4).map((n) => ({ path: n.path, line: 3 }))]
      : result.citations;
    const citations = refs.map(({ path, line }) => {
      const note = this.paths.get(path);
      check(note);
      const { markdown, ...metadata } = note;
      const quote = markdown.split("\n")[line - 1];
      check(quote !== undefined);
      return {
        ...metadata,
        line,
        quote,
        revision: this.revision,
        open: { id: note.id, digest: note.digest, revision: this.revision, line },
      };
    });
    const abstained = ambiguous || result.abstained;
    const answer = ambiguous
      ? "Multiple active team notes share this title. Check the cited records before choosing a decision."
      : result.answer;
    return {
      answer,
      abstained,
      confidence: result.confidence,
      ...formatAnswerEvidence({ ...result, abstained, citations }),
      citations,
    };
  }
}

export class TeamIndex {
  private current?: Snapshot;
  private failed = false;
  constructor(
    readonly store: Store,
    readonly repository: NoteRepository,
  ) {}
  close() {
    if (this.current) {
      this.current.retired = true;
      this.current.release();
      this.current = undefined;
    }
  }
  // Synchronous rebuilds serialize publication. Readers already in flight hold a lease.
  refresh() {
    try {
      const revision = this.repository.head();
      const epoch = this.store.settings().epoch;
      if (
        this.current?.revision === revision &&
        this.current.epoch === epoch &&
        this.current.notes.length ===
          this.store.db.prepare("SELECT COUNT(*) AS n FROM shares WHERE state='saved'").get()?.n
      ) {
        this.current.verified = this.store.now();
      } else {
        const files = this.repository.read(revision);
        const notes = this.store.all("saved").map((row) => {
          const markdown = files.get(row.id);
          check(markdown && digest(markdown) === row.digest);
          return {
            id: row.id,
            path: notePath(row.id),
            markdown,
            title: markdown.split("\n")[0].slice(2),
            contributor: row.actor,
            date: new Date(row.created).toISOString(),
            digest: row.digest,
            replaces: row.replaces,
          };
        });
        // Unapproved files never enter the index. Refuse a stale build on head movement.
        check(this.repository.head() === revision && this.store.settings().epoch === epoch);
        const next = new Snapshot(revision, notes, epoch, this.store.now());
        this.close();
        this.current = next;
      }
      this.failed = false;
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }
  private acquire(actor: Actor, snapshot = this.current) {
    this.store.active(actor);
    check(
      snapshot &&
        snapshot.epoch === this.store.settings().epoch &&
        this.store.now() - snapshot.verified < 300000,
    );
    return snapshot;
  }
  private info(s: Snapshot) {
    return {
      team: this.store.settings().name,
      revision: s.revision,
      verified: new Date(s.verified).toISOString(),
      stale: this.failed || s.retired,
    };
  }
  status(actor: Actor, id: string) {
    this.store.active(actor, true);
    const row = this.store.share(id);
    check(row?.actor === actor.name);
    let state = row.state;
    if (state === "saved") {
      const s = this.current;
      state =
        s &&
        s.epoch === this.store.settings().epoch &&
        this.store.now() - s.verified < 300000 &&
        s.ids.get(id)?.digest === row.digest
          ? "searchable"
          : "saved_indexing";
    }
    if (state === "removed") state = "withdrawn";
    if (state === "awaiting_approval" && row.expires <= this.store.now()) state = "expired";
    return { team: this.store.settings().name, id, state, revision: row.revision };
  }
  async ask(actor: Actor, question: string) {
    check(question.trim() && question.length <= 1000);
    const snapshot = this.acquire(actor);
    snapshot.readers++;
    try {
      const answer = await snapshot.answer(question);
      this.acquire(actor, snapshot);
      const ids = new Set(answer.citations.map((c) => c.id));
      for (const id of ids)
        this.store.audit(
          actor.name,
          answer.abstained ? "match" : "cite",
          id,
          "ok",
          snapshot.revision,
        );
      if (!ids.size) this.store.audit(actor.name, "ask", "", "empty", snapshot.revision);
      return { ...this.info(snapshot), ...answer };
    } finally {
      snapshot.readers--;
      snapshot.release();
    }
  }
  read(actor: Actor, id: string, line = 1, hash?: string, revision?: string) {
    const s = this.acquire(actor);
    const note = s.ids.get(id);
    check(note && Number.isInteger(line) && line > 0);
    const { markdown, ...metadata } = note;
    this.store.audit(actor.name, "read", id, "ok", s.revision);
    if ((hash && hash !== note.digest) || (!hash && revision && revision !== s.revision)) {
      return { ...this.info(s), message: "Source changed since this answer", openCurrent: { id } };
    }
    const lines = markdown.trimEnd().split("\n");
    check(line <= lines.length);
    const endLine = Math.min(lines.length, line + 19);
    return {
      ...this.info(s),
      ...metadata,
      rating: "N/A · Unscored",
      line,
      endLine,
      excerpt: lines.slice(line - 1, endLine).join("\n"),
    };
  }
  recent(actor: Actor, cursor?: string, limit = 10) {
    const s = this.acquire(actor);
    check(Number.isInteger(limit) && limit > 0 && limit <= 25);
    const start = cursor ? s.notes.findIndex((n) => n.id === cursor) + 1 : 0;
    check(!cursor || start);
    const notes = s.notes
      .slice(start, start + limit)
      .map(({ markdown: _markdown, ...info }) => info);
    this.store.audit(actor.name, "recent", "", "ok", s.revision);
    return {
      ...this.info(s),
      notes,
      cursor: start + limit < s.notes.length ? notes.at(-1)?.id : null,
    };
  }
}
