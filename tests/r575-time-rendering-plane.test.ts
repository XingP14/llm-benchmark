/**
 * R575 -- the TIME-RENDERING plane (llm-benchmark, web).
 *
 * R571 asked what a FAILED POST leaves behind (an orphan PENDING row).
 * R573 asked what an INTERRUPTED RUN leaves behind (a RUNNING row forever) and
 * noted in passing that `started_at` is written once and never compared.
 * R574 (woclaw) asked whether a read path was writing.  This suite asks the
 * question none of them can:
 *
 *     The row carries a UTC wall-clock string with no zone marker and no
 *     milliseconds.  What does the product SHOW the operator?
 *
 * THE DEFECT (all MEASURED against the real Express app + real SQLite file +
 * the real `public/js/evaluation.js` renderer loaded in a VM, with
 * process.env.TZ = Asia/Shanghai and the browser's own `new Date(...)`):
 *
 *   F1  THE COLUMNS ARE UTC AND SAY SO NOWHERE.
 *       `evaluations.created_at` is `DATETIME DEFAULT CURRENT_TIMESTAMP`
 *       (src/web/db/database.ts:135), and SQLite's CURRENT_TIMESTAMP is UTC.
 *       `started_at` / `completed_at` are written with
 *       `datetime(?)` (src/web/engine/evaluator.ts:82/:164/:172/:184), which
 *       also normalises to UTC.  Measured: a row written seconds after an
 *       Asia/Shanghai host clock reads 01:5x renders as 17:5x -- i.e. the
 *       stored value is the UTC wall clock.  All three come back over HTTP as
 *       `"YYYY-MM-DD HH:MM:SS"` -- no `Z`, no `+08:00`, no `localtime` anywhere
 *       in src/ (census arm I).
 *
 *   F2  THE RENDERER PARSES IT AS LOCAL, SO THE OPERATOR SEES A TIME 8 HOURS
 *       EARLIER THAN IT HAPPENED.  `public/js/evaluation.js:46` is
 *       `new Date(h.created_at).toLocaleString('zh-CN')`; ECMAScript parses a
 *       date-TIME string without a zone designator as LOCAL time.  Measured:
 *       the history list renders `2026/12/24 17:54:33` for a moment whose real
 *       local wall clock is `2026/12/25 01:54:33`.  :89/:90 do the same for
 *       started_at / completed_at in the detail view.
 *
 *   F3  THE SAME RENDERER IS CORRECT FOR AN ISO-Z ROW -- SO THE TWO SIDES
 *       DISAGREE AND THE DEFECT IS THE PRODUCER'S FORMAT, NOT THE RENDERER'S
 *       ARITHMETIC.  Measured (arm E): a row whose created_at is
 *       `2026-12-24T17:40:56.141Z` renders `2026/12/25 01:40:56` through the
 *       exact same function.  Nothing in the schema says which format a row
 *       will be in, and the table today can hold both.
 *
 *   F4  `datetime(?)` SILENTLY DROPS THE MILLISECONDS THE ENGINE PASSES IT.
 *       evaluator.ts passes `new Date().toISOString()` (`...:56.141Z`);
 *       `datetime()` returns `...:56` (measured).  A run that took 300 ms is
 *       stored as started_at == completed_at and rendered `0秒`; a 900 ms run
 *       renders `1秒`.  The duration helper's own arithmetic is sound (arm J),
 *       so the loss is entirely in the store's resolution.
 *
 *   F5  ONE-SECOND RESOLUTION + `ORDER BY created_at DESC LIMIT 50` WITH NO
 *       TIE-BREAKER MEANS THE ROW THAT FALLS OFF THE PAGE IS DECIDED BY THE
 *       UUID's LEXICOGRAPHIC ORDER, NOT BY RECENCY.
 *       Measured (arm H): 51 rows written in one second; the real
 *       GET /api/evaluations returns 50 of them in STRICTLY id-descending
 *       order -- the surviving set equals the top-50 of a plain `sort().reverse()`
 *       of the ids, i.e. it is the GROUP BY e.id index that breaks the tie,
 *       not `created_at` (which is identical for all 51 rows) and not the
 *       insertion order.  So with ids assigned by `randomUUID()`
 *       (src/web/engine/task.ts:40) the just-started run is dropped roughly
 *       one time in ten (measured 1/10) and the page order is random noise.
 *       Arm H2 pins the same fact from the other side: when ids are handed
 *       out in descending order, the NEWEST row is the one dropped.
 *       NOTE: the same query WITHOUT `GROUP BY e.id` returns rowid order
 *       (oldest 50) instead -- the tie order is a query-plan artefact.
 *
 * WHY THIS FILE DELIBERATELY DOES NOT DO
 *
 * It asserts no correct behaviour.  Each repair is a product decision:
 *   F1/F2 -- fix the producer (write ISO-8601 with `Z`, or `strftime('%Y-%m-%dT%H:%M:%fZ')`),
 *            fix the renderer (append 'Z' / parse as UTC when no zone is
 *            present), or store epoch ms.  Which side owns the contract is a
 *            decision, and arm E pins that the renderer alone is already right.
 *   F4     -- keep `datetime()` (1 s is enough for a duration display) or
 *            store `%f`.  Not a bug in the arithmetic; a resolution choice.
 *   F5     -- add a tie-breaker (`ORDER BY created_at DESC, rowid DESC`), or
 *            store a sub-second timestamp, or paginate.
 * All recorded father-gated.
 *
 * HARNESS NOTES (all measured on this file)
 *
 * 1. THE RENDERER IS THE PRODUCT FILE, NOT A RE-IMPLEMENTATION.  `public/js/
 *    evaluation.js` is read from disk and run in a `vm` context with a tiny
 *    fake DOM; `renderHistory` / `showResult` / `calcDuration` are taken from
 *    that context.  There is no jsdom in this repo's dependencies.
 * 2. THE ZONE IS SET AT RUNTIME, NOT ASSUMED.  `process.env.TZ =
 *    'Asia/Shanghai'` is applied in beforeAll and restored in afterAll; arm A
 *    measures `new Date().getTimezoneOffset()` so a host that is already CST
 *    still proves the assertion is about the offset and not about the host.
 *    (Node 22 honours a runtime TZ change: the offset flips in-process.)
 * 3. NO ENGINE RUN IS TRIGGERED.  Rows are written with the product's own
 *    INSERT/UPDATE statements (the same SQL text, read out of src/ by the
 *    census arm) and read back over real HTTP, so no outbound fetch happens.
 * 4. NO CREDENTIAL IS PRINTED OR ASSERTED.  The fixture config carries an
 *    opaque placeholder; the suite never calls the adapter.
 * 5. THIS SUITE WAS A DRAFT FROM THE PREVIOUS TICK; TWO OF ITS ARMS WERE WRONG
 *    AND THE R575 MUTATION MATRIX IS WHAT SAID SO (scripts/r575_matrix.py).
 *    (a) arm H asserted "the page shows the oldest 50 and drops the newest".
 *        Measured: it drops the lexicographically SMALLEST ID, wherever it was
 *        inserted -- the tie is broken by the GROUP BY e.id index, not by
 *        recency.  Rewritten to pin that, with ids assigned by ROTATION so that
 *        a recency-driven drop (either direction) would be a different row;
 *        arm H2 pins the mechanism from the other side.
 *    (b) arm I counted 3 toISOString() (there are 5: 4 datetime(?) arguments
 *        plus the /health ts) and 4 new Date( (there are 5), and asserted that
 *        NO test loads the renderer -- while it is itself that test.  The
 *        subject set now excludes this file and asserts the walk found the tree.
 *    (c) arm J read its row through the LIMIT-50 list, which arms H/H2 fill
 *        with 51 rows in one second -> shared-state cascade (R573-9).  It now
 *        reads the DETAIL endpoint, the same row shape, one fewer dependency.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

// The host is a shared box: two bcrypt(10) hashes in the fixture (initAdminUser
// + resetDatabase) have to fit in the hook budget.  Measured 280 s wall for this
// file under load average ~75, so the default 10 s testTimeout is not a
// measurement of the product -- it is a measurement of the neighbours.
jest.setTimeout(600_000);
import authRoutes from '../src/web/routes/auth';
import evaluationsRoutes from '../src/web/routes/evaluations';
import { getDatabase, initAdminUser, resetDatabase, resetSingleton } from '../src/web/db/database';

const REPO = path.join(__dirname, '..');
const RENDERER = path.join(REPO, 'public/js/evaluation.js');
const EVALUATOR = path.join(REPO, 'src/web/engine/evaluator.ts');
const ROUTE = path.join(REPO, 'src/web/routes/evaluations.ts');

const ORIGINAL_TZ = process.env.TZ;

interface RenderBox {
  html: Record<string, string>;
}

function loadRenderer(): {
  renderHistory: (h: unknown[]) => void;
  showResult: (d: unknown) => void;
  calcDuration: (a: string, b: string) => string;
  box: RenderBox;
} {
  const box: RenderBox = { html: {} };
  const el = (id: string) => ({
    set innerHTML(v: string) {
      box.html[id] = v;
    },
    get innerHTML() {
      return box.html[id] ?? '';
    },
    set textContent(_v: string) {},
    classList: { add() {}, remove() {} },
  });
  const ctx: any = {
    console,
    document: {
      addEventListener: () => {},
      getElementById: (id: string) => el(id),
      querySelectorAll: () => [],
      createElement: () => ({ set textContent(_v: string) {}, innerHTML: '' }),
    },
    window: {},
    localStorage: { getItem: () => null },
  };
  vm.createContext(ctx);
  vm.runInContext(
    fs.readFileSync(RENDERER, 'utf8') +
      '\nthis.__renderHistory = renderHistory; this.__showResult = showResult; this.__calcDuration = calcDuration;',
    ctx,
  );
  return {
    renderHistory: ctx.__renderHistory,
    showResult: ctx.__showResult,
    calcDuration: ctx.__calcDuration,
    box,
  };
}

let app: Express;
let token: string;
let uid: number;

const db = () => getDatabase();
const row = (sql: string, ...args: unknown[]): any => (db().prepare(sql).get(...args) as any);
const count = (sql: string, ...args: unknown[]): number => Number((db().prepare(sql).get(...args) as any).n);

/** the product's own INSERT + engine's own UPDATE, spelled as src/ spells them */
function seedEvaluation(id: string, opts: { created?: string; started?: string; completed?: string } = {}) {
  const d = db();
  if (opts.created) {
    // explicit shape, only used by the ISO-Z contrast arm
    d.prepare('INSERT INTO evaluations (id,user_id,status,created_at) VALUES (?,?,?,?)')
      .run(id, uid, 'COMPLETED', opts.created);
  } else {
    d.prepare('INSERT INTO evaluations (id,user_id,status) VALUES (?,?,?)').run(id, uid, 'PENDING');
  }
  if (opts.started) {
    d.prepare('UPDATE evaluations SET status=?, started_at=datetime(?) WHERE id=?')
      .run('RUNNING', opts.started, id);
  }
  if (opts.completed) {
    d.prepare('UPDATE evaluations SET status=?, completed_at=datetime(?) WHERE id=?')
      .run('COMPLETED', opts.completed, id);
  }
}

beforeAll(async () => {
  process.env.TZ = 'Asia/Shanghai';
  resetSingleton();
  initAdminUser();
  resetDatabase();

  app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/evaluations', evaluationsRoutes);

  const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
  token = login.body.token;
  uid = Number(row('SELECT id FROM users WHERE username=?', 'admin').id);
});

afterAll(() => {
  process.env.TZ = ORIGINAL_TZ;
});

describe('r575 -- the time-rendering plane: a UTC wall-clock string with no zone shown as if it were local', () => {
  // (0) premise: the process really is on a non-UTC zone, measured not assumed
  it('arm (0): premise -- the runtime zone is +08:00 and a bare date-time string is parsed as LOCAL', () => {
    expect(new Date().getTimezoneOffset()).toBe(-480);
    const bare = '2026-12-24 17:40:56';
    expect(new Date(bare).toISOString()).toBe('2026-12-24T09:40:56.000Z');
    expect(new Date(bare + 'Z').toISOString()).toBe('2026-12-24T17:40:56.000Z');
  });

  // A. producer: SQLite CURRENT_TIMESTAMP is UTC, and the host clock is not
  it('arm A: created_at is written as a UTC naive string, 8h behind the local wall clock', async () => {
    const id = 'r575-a';
    const before = Date.now();
    seedEvaluation(id);
    const after = Date.now();

    const created = row('SELECT created_at AS created_at FROM evaluations WHERE id=?', id);
    expect(created.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/); // no zone marker, no ms

    const storedAsUtc = Date.parse(created.created_at.replace(' ', 'T') + 'Z');
    const storedAsLocal = Date.parse(created.created_at.replace(' ', 'T'));
    expect(storedAsUtc).toBeGreaterThanOrEqual(before - 1000);
    expect(storedAsUtc).toBeLessThanOrEqual(after + 1000);
    // parsed as local it is 8h off -- the renderer's reading
    expect(storedAsLocal).toBe(storedAsUtc - 8 * 3600 * 1000);
  });

  // B. transport: nothing adds a zone marker on the way out
  it('arm B: all three time columns come back over HTTP without a zone marker', async () => {
    seedEvaluation('r575-b', { started: '2026-12-24T17:40:56.141Z', completed: '2026-12-24T17:41:56.141Z' });
    const res = await request(app).get('/api/evaluations').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const row = res.body.find((r: any) => r.id === 'r575-b');
    for (const col of ['created_at', 'started_at', 'completed_at']) {
      expect(String(row[col])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      expect(String(row[col])).not.toMatch(/Z$|[+-]\d{2}:?\d{2}$/);
    }
  });

  // C. the history list: rendered 8h behind the real local wall clock
  it('arm C: the history list renders the UTC string as local -- 8 hours earlier than it happened', async () => {
    seedEvaluation('r575-c', { started: '2026-12-24T17:40:56.141Z', completed: '2026-12-24T17:41:56.141Z' });
    const res = await request(app).get('/api/evaluations').set('Authorization', `Bearer ${token}`);
    const httpRow = res.body.find((r: any) => r.id === 'r575-c');
    const stored = String(httpRow.created_at); // e.g. "2026-12-24 17:5x:xx" -- a UTC wall clock with no zone

    const r = loadRenderer();
    r.renderHistory([httpRow]);
    const shown = (r.box.html.historyList.match(/\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2}/) || [])[0] as string;

    const utcMs = Date.parse(stored.replace(' ', 'T') + 'Z');
    const trueLocal = new Date(utcMs).toLocaleString('zh-CN');
    expect(shown).toBe(new Date(stored).toLocaleString('zh-CN')); // what it does: parsed as LOCAL
    expect(shown).not.toBe(trueLocal);
    // and the gap is exactly the zone offset
    const shownMs = Date.parse(shown.replace(/\//g, '-').replace(' ', 'T'));
    expect(utcMs - shownMs).toBe(8 * 3600 * 1000);
  });

  // D. the detail view: same for started_at / completed_at
  it('arm D: the detail view renders started_at / completed_at the same 8h-behind way', async () => {
    seedEvaluation('r575-d', { started: '2026-12-24T17:40:56.141Z', completed: '2026-12-24T17:41:56.141Z' });
    const idRes = await request(app).get('/api/evaluations/r575-d').set('Authorization', `Bearer ${token}`);
    const evaluation = idRes.body;

    const r = loadRenderer();
    r.showResult({ evaluation, results: [] });
    const html = r.box.html.resultContent;
    const starts = [...html.matchAll(/\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2}/g)].map(m => m[0]);
    expect(starts.length).toBe(2);
    expect(starts[0]).toBe(new Date(String(evaluation.started_at)).toLocaleString('zh-CN'));
    expect(starts[0]).not.toBe(
      new Date(Date.parse(String(evaluation.started_at).replace(' ', 'T') + 'Z')).toLocaleString('zh-CN'),
    );
  });

  // E. contrast: an ISO-Z row renders CORRECTLY through the same function
  it('arm E: contrast -- an ISO-Z row renders the correct local time (the producer format is the defect)', async () => {
    seedEvaluation('r575-e', { created: '2026-12-24T17:40:56.141Z' });
    const res = await request(app).get('/api/evaluations').set('Authorization', `Bearer ${token}`);
    const httpRow = res.body.find((r: any) => r.id === 'r575-e');
    expect(String(httpRow.created_at)).toBe('2026-12-24T17:40:56.141Z');

    const r = loadRenderer();
    r.renderHistory([httpRow]);
    const shown = (r.box.html.historyList.match(/\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2}/) || [])[0];
    expect(shown).toBe(new Date('2026-12-24T17:40:56.141Z').toLocaleString('zh-CN'));
    expect(shown).toBe('2026/12/25 01:40:56');
  });

  // F. the store drops the milliseconds the engine hands it
  it('arm F: datetime(?) drops the milliseconds the engine passes, so started_at == the whole second', () => {
    const iso = '2026-12-24T17:40:56.141Z';
    const stored: any = db().prepare('SELECT datetime(?) d').get(iso);
    expect(stored.d).toBe('2026-12-24 17:40:56');
    expect(stored.d).not.toMatch(/\.\d/);
    // the engine's four statements really are spelled datetime(?)
    const src = fs.readFileSync(EVALUATOR, 'utf8');
    expect((src.match(/datetime\(\?\)/g) || []).length).toBe(4);
  });

  // G. a sub-second run renders as "0秒"
  it('arm G: a 300 ms run is stored with started_at == completed_at and renders 0秒', async () => {
    seedEvaluation('r575-g', { started: '2026-12-24T18:00:00.200Z', completed: '2026-12-24T18:00:00.500Z' });
    const res = await request(app).get('/api/evaluations').set('Authorization', `Bearer ${token}`);
    const row = res.body.find((r: any) => r.id === 'r575-g');
    expect(row.started_at).toBe(row.completed_at);

    const r = loadRenderer();
    r.renderHistory([row]);
    expect(r.box.html.historyList).toContain('耗时: 0秒');
  });

  // H. one-second resolution + LIMIT 50 with no tie-breaker: the tie is broken by
  //    the GROUP BY e.id index, so the dropped row is decided by id ORDER, not recency.
  //    Ids are assigned by ROTATION (id for insertion n = (n+25)%51+1) so that three
  //    candidate selections are all different: the lexicographically smallest id lands
  //    in the MIDDLE of the insert order (n=26), the max id lands at n=25, and the
  //    newest insert (n=51) carries id 26.  A drop driven by recency (either direction)
  //    would therefore NOT be the row that disappears.
  it('arm H: 51 rows in one second -- the page drops the lexicographically smallest id, wherever it was inserted', async () => {
    resetDatabase();
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.token;
    uid = Number(row('SELECT id FROM users WHERE username=?', 'admin').id);

    const ids = Array.from({ length: 51 }, (_, n) =>
      'r575-h-' + String((((n + 1) + 25) % 51) + 1).padStart(2, '0'));
    expect(ids[25]).toBe('r575-h-01');   // the smallest id sits in the MIDDLE of the insert order
    expect(ids[50]).toBe('r575-h-26');   // the newest insert is not the smallest id

    const t0 = Date.now();
    for (const id of ids) {
      db().prepare('INSERT INTO evaluations (id,user_id,status) VALUES (?,?,?)').run(id, uid, 'COMPLETED');
    }
    const distinct: number = count("SELECT COUNT(DISTINCT created_at) n FROM evaluations WHERE id LIKE 'r575-h-%'");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(distinct).toBe(1);

    const res = await request(app).get('/api/evaluations').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(50);
    const pageIds = res.body.map((r: any) => r.id);

    // the surviving set is exactly the top-50 by id, and the page is in id-descending order
    expect(pageIds).toEqual(ids.slice().sort().reverse().slice(0, 50));
    // so the row dropped is the SMALLEST id -- inserted 26th, neither first nor last
    expect(pageIds).not.toContain('r575-h-01');
    expect(pageIds[0]).toBe('r575-h-51');
    // and a recency-driven drop is ruled out from both sides
    expect(pageIds).toContain(ids[0]);    // the OLDEST insert survives
    expect(pageIds).not.toContain(ids[25]); // a middle insert is the one missing
    expect(pageIds.length).toBe(50);
  });

  // H2. the mechanism stated positively: hand out ids DESCENDING and the NEWEST
  //     (last-inserted, smallest id) is the row that disappears.
  it('arm H2: ids handed out descending -- the NEWEST row is the one that falls off the page', async () => {
    resetDatabase();
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.token;
    uid = Number(row('SELECT id FROM users WHERE username=?', 'admin').id);

    const ids = Array.from({ length: 51 }, (_, i) => 'r575-k-' + String(51 - i).padStart(2, '0'));
    for (const id of ids) {
      db().prepare('INSERT INTO evaluations (id,user_id,status) VALUES (?,?,?)').run(id, uid, 'COMPLETED');
    }
    expect(count("SELECT COUNT(DISTINCT created_at) n FROM evaluations WHERE id LIKE 'r575-k-%'")).toBe(1);

    const res = await request(app).get('/api/evaluations').set('Authorization', `Bearer ${token}`);
    const pageIds = res.body.map((r: any) => r.id);
    expect(pageIds.length).toBe(50);
    expect(pageIds).not.toContain('r575-k-01');      // last inserted = the newest
    expect(pageIds).toContain('r575-k-51');          // first inserted = the oldest
    expect(pageIds).toEqual(ids.slice().sort().reverse().slice(0, 50));
  });

  // I. censuses
  it('arm I: census -- no zone marker in src/web, 5 new Date() in public/js, no OTHER test loads the renderer', () => {
    const srcFiles: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) srcFiles.push(p);
      }
    };
    walk(path.join(REPO, 'src/web'));
    const srcAll = srcFiles.map(p => fs.readFileSync(p, 'utf8')).join('\n');
    // no ISO-Z writer, no localtime, no epoch-ms store: nothing declares the zone.
    // 5 `toISOString()` sites: the 4 datetime(?) arguments in evaluator.ts + the /health ts.
    expect(srcAll).not.toMatch(/toISOString\(\)\s*[;,)]?\s*$/m);
    expect((srcAll.match(/toISOString\(\)/g) || []).length).toBe(5);
    expect(srcAll).not.toContain('localtime');
    expect(srcAll).not.toMatch(/'\+\d{2}:\d{2}'|"Z"/);

    const js = fs.readFileSync(RENDERER, 'utf8');
    expect((js.match(/new Date\(/g) || []).length).toBe(5); // :46 :58(x2) :89 :90
    expect(js).toContain("toLocaleString('zh-CN')");

    // no OTHER test loads public/js/evaluation.js -- this suite is the first reader.
    // (the subject set excludes this file: it necessarily names the renderer)
    const testsDir = path.join(REPO, 'tests');
    const testFiles: string[] = [];
    const walkT = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walkT(p);
        else if (e.name.endsWith('.ts')) testFiles.push(p);
      }
    };
    walkT(testsDir);
    expect(testFiles.length).toBeGreaterThan(100); // the walk really found the tree
    const hits = testFiles
      .filter(p => p !== __filename)
      .filter(p => fs.readFileSync(p, 'utf8').includes('evaluation.js'));
    expect(hits).toEqual([]);
  });

  // J. control: the duration arithmetic itself is sound.
  //    Read through the DETAIL endpoint, not the LIMIT-50 list: arm H/H2 leave 51 rows
  //    behind in the same second, so a listed lookup would be a shared-state cascade
  //    (R573-9), not a measurement of the duration path.
  it('arm J: control -- a 60 s run renders 1分0秒, so the duration path is not the defect', async () => {
    seedEvaluation('r575-j', { started: '2026-12-24T17:40:56.141Z', completed: '2026-12-24T17:41:56.141Z' });
    const res = await request(app).get('/api/evaluations/r575-j').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const row = res.body as any;
    expect(row.id).toBe('r575-j');
    const r = loadRenderer();
    r.renderHistory([row]);
    expect(r.box.html.historyList).toContain('耗时: 1分0秒');
    expect(r.calcDuration(row.started_at, row.completed_at)).toBe('1分0秒');
  });
});
