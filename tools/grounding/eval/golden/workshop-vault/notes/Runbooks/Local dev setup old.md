# Local dev setup (old)

**Superseded by [[Local dev setup]].** Node 18 and the all-in-one script are gone.

1. Install Node **18** with nvm.
2. `git clone` the repo, `npm install`.
3. Copy `.env.example` to `.env` and fill in values.
4. `npm run dev:all` starts the API on port **3000**, the cron emulator and a file watcher.
5. Browse to http://localhost:3000.
6. Data: copy a recent backup down from the bucket and use it directly.

## Problems that ended it
- Node 18 left maintenance, and `better-sqlite3` stopped publishing binaries for it.
- Using a real backup on a laptop put customers' names and phones on a personal machine. The seed script in [[Local dev setup]] replaces it.
- The cron emulator hid the overlap bug described in [[Reminder emails old design]].

Server-side counterpart: [[Deploy steps old]].
