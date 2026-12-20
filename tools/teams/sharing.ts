import { randomUUID } from "node:crypto";
import { Conflict, digest, NoteRepository } from "./git.js";
import { type Actor, check, Denied, secret, type Share, Store } from "./store.js";

export function allowed(markdown: string, blocked: string) {
  check(
    Buffer.byteLength(markdown) <= 16384 && !/[\p{Cc}\p{Cf}]/u.test(markdown.replace(/\n/g, "")),
  );
  check(
    !/-----BEGIN [\w ]*PRIVATE KEY-----|(?:api[_ -]?key|password|token|secret)\s*[:=]|bearer\s+\S+|(?:^|\W)[\w-]{43}(?![\w-])/i.test(
      markdown,
    ),
  );
  check(!blocked || !markdown.toLowerCase().includes(blocked.toLowerCase()));
}

export function seal(team: string, row: Share) {
  return digest(
    JSON.stringify([
      team,
      row.id,
      row.actor,
      row.grantKey,
      row.policy,
      row.created,
      row.expires,
      row.digest,
      row.nonce,
      row.replaces,
    ]),
  );
}

export class Sharing {
  constructor(
    readonly store: Store,
    readonly repository: NoteRepository,
  ) {}
  private valid(row: Share) {
    const settings = this.store.settings();
    check(
      row.policy === settings.policy &&
        seal(settings.id, row) === row.seal &&
        digest(row.markdown) === row.digest,
    );
    allowed(row.markdown, settings.blocked);
    if (row.replaces) {
      const old = this.store.share(row.replaces);
      check(old?.state === "saved" && old.actor === row.actor);
    }
  }
  preview(actor: Actor, title: string, draft: string, replaces?: string, edit?: string) {
    return this.store.transaction(() => {
      this.store.active(actor, true);
      const config = this.store.settings();
      check(!config.paused && actor.channel === "mcp");
      title = title.trim();
      draft = draft.replace(/\r\n?/g, "\n").trim();
      check(title && title.length <= 120 && !title.includes("\n") && draft);
      const markdown = "# " + title + "\n\n" + draft + "\n";
      const created = this.store.now();
      const row: Share = {
        grantKey: actor.key,
        id: randomUUID(),
        actor: actor.name,
        markdown,
        title,
        created,
        expires: created + 600000,
        nonce: secret(),
        digest: digest(markdown),
        policy: config.policy,
        seal: "",
        state: "awaiting_approval",
        revision: null,
        replaces: replaces ?? null,
      };
      row.seal = seal(config.id, row);
      this.valid(row);
      if (edit) {
        const prior = this.store.share(edit);
        check(prior?.actor === actor.name && prior.state === "awaiting_approval");
        this.store.state(prior, "cancelled");
      }
      this.store.db
        .prepare(
          "INSERT INTO shares (id,actor,title,markdown,digest,nonce,created,expires,policy,seal,state,revision,replaces,grantKey) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          row.id,
          row.actor,
          title,
          markdown,
          row.digest,
          row.nonce,
          created,
          row.expires,
          row.policy,
          row.seal,
          row.state,
          null,
          row.replaces,
          row.grantKey,
        );
      this.store.audit(actor.name, "preview", row.id);
      return {
        id: row.id,
        team: config.name,
        contributor: actor.name,
        visibility: "All team members",
        markdown,
        expires: new Date(row.expires).toISOString(),
        state: row.state,
        replaces: row.replaces,
        warning: "Check for private details before sharing. Git retains history.",
      };
    });
  }
  review(actor: Actor, id: string) {
    this.store.active(actor, true);
    const row = this.store.share(id);
    check(actor.channel === "browser" && row?.actor === actor.name);
    return row;
  }
  decide(actor: Actor, id: string, expected: string, action: string) {
    return this.store.transaction(() => {
      const row = this.review(actor, id);
      check(expected === row.seal);
      if (row.state !== "awaiting_approval") return row.state;
      if (action === "cancel") {
        this.store.state(row, "cancelled");
        return "cancelled";
      }
      check(
        action === "approve" && !this.store.settings().paused && row.expires > this.store.now(),
      );
      this.valid(row);
      // The pending row IS the outbox. No separate enqueue after the transaction.
      this.store.db.prepare("UPDATE shares SET state='pending' WHERE id=?").run(id);
      this.store.audit(actor.name, "approve", id, "pending");
      return "pending";
    });
  }
  reconcile() {
    this.store.maintain();
    for (const item of this.store.all("pending")) {
      this.store.transaction(() => {
        const row = this.store.share(item.id);
        if (row?.state !== "pending") return;
        try {
          // Resolve an ambiguous previous commit even while paused. Never send
          // a fresh write until permissions and policy are checked again.
          let revision = this.repository.receipt(row);
          if (!revision) {
            if (this.store.settings().paused) return;
            this.valid(row);
            check(
              this.store.db
                .prepare(
                  "SELECT 1 FROM members WHERE name=? AND role='contributor' AND expires>? AND mcp=?",
                )
                .get(row.actor, this.store.now(), row.grantKey),
            );
            revision = this.repository.create(row);
          }
          this.store.state(row, "saved", revision);
          if (row.replaces) {
            const old = this.store.share(row.replaces);
            if (old?.state === "saved") {
              this.store.state(old, "superseded");
              this.store.db.exec("UPDATE settings SET epoch=epoch+1");
            }
          }
        } catch (error) {
          if (error instanceof Denied) this.store.state(row, "blocked");
          else if (error instanceof Conflict) this.store.state(row, "conflict");
          else throw error;
        }
      });
    }
    for (const row of this.store.all("withdrawn")) {
      // The tombstone already blocks serving this note, even if Git is offline.
      if (this.repository.has(row.id) && this.repository.receipt(row))
        this.repository.remove(row.id, row.withdrawnBy!);
      this.store.transaction(() => this.store.state(row, "removed"));
    }
  }
}
