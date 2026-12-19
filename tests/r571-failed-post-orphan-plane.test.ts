/**
 * R571 -- the FAILED-POST ORPHAN plane (llm-benchmark, web).
 *
 * R475 / R486 pinned what POST /api/evaluations accepts (cross-tenant ids,
 * duplicate ids) and R518 pinned what DELETE /api/configs does with a FK it
 * cannot satisfy.  All of those suites ASSUME the failed POST wrote nothing --
 * r475 arm (4) says so in a comment in so many words:
 *
 *     "// And no evaluation row was left behind by the aborted transaction."
 *
 * THIS SUITE ASKS WHETHER THERE IS AN ABORTED TRANSACTION AT ALL.
 *
 *   F1  THERE IS NO TRANSACTION.  `POST /api/evaluations`
 *       (src/web/routes/evaluations.ts:115-155) does three writes in a row
 *       with nothing between them:
 *
 *         :129  INSERT INTO evaluations (...)          <- commits immediately
 *         :145  INSERT INTO evaluation_configs ...      <- one statement PER id
 *         :150  engine.run(...)                         <- never reached
 *
 *       `src/` contains exactly ONE `db.transaction` call and it is in
 *       `src/web/db/database.ts:71` (the test-reset helper).  The route's
 *       only rollback is SQLite's own statement-level rollback: the single
 *       INSERT that raised the FK constraint did not land -- everything
 *       written BEFORE it already did.
 *
 *   F2  SO A 400 LEAVES A REAL EVALUATION ROW BEHIND.  Measured against the
 *       real Express app and a real SQLite file: POST { config_ids: [c1, 9999] }
 *       answers 400 `{"error":"FOREIGN KEY constraint failed"}` and the
 *       `evaluations` table holds ONE row with `status='PENDING'`.  With the
 *       missing id FIRST the row is still written and `evaluation_configs`
 *       holds ZERO links -- the row is committed before the loop on any
 *       ordering, not as a side effect of the partial link.
 *
 *   F3  THE ORPHAN IS FULLY SERVED.  GET /api/evaluations lists it (with
 *       `config_names` of the valid config), GET /api/evaluations/:id is 200,
 *       GET /api/evaluations/:id/results is 200 with a ranked block of zeros.
 *       It is indistinguishable from a queued evaluation the user is waiting
 *       for.
 *
 *   F4  IT CAN NEVER LEAVE PENDING, AND THERE IS NO DELETE ROUTE.  The only
 *       production writer of `evaluations.status` is `engine.run()` (four
 *       `UPDATE evaluations SET status` sites, all in src/web/engine/evaluator.ts)
 *       and the engine is never invoked for the failed POST.  The route file
 *       declares no `router.delete`, so `DELETE /api/evaluations/:id` is
 *       answered by Express's default 404 (text/html) and the row stays.
 *       A later valid POST succeeds -- so orphans simply accumulate.
 *
 *   F5  THE TASK SLOT IS POISONED TOO.  `taskManager.startTask()` (:116)
 *       runs BEFORE any write, so after the 400 the singleton still holds
 *       `{status:'PENDING', configs:[<valid>, 9999]}` -- a task that never
 *       ran, never will, and still owns the slot with an id that names no
 *       config.  (r473's `clear()` having zero production callers is why
 *       nothing resets it.)
 *
 *   F6  AND THE SUITE THAT LOOKED AT THIS PATH ASSERTED THE OTHER TABLE.
 *       r475 arm (4) reads `evaluation_configs` for the missing id (0 rows),
 *       which is TRUE, while its comment claims the evaluations row was
 *       rolled back -- which is FALSE.  The assertion's subject is the one
 *       table that DID roll back, so the arm passes over the row that did
 *       not.  This is the reason the defect has been in the tree unseen.
 *
 * HOUSE STYLE (shared with R535 / R537 / R539 / R546 / R548 / R551 / R553 / R556):
 * every arm PINS the observed defective behaviour, so the suite is GREEN on
 * the defective tree and a REPAIR flips the corresponding arm RED.  That is
 * the kill signal.  (This repo's CI runs the WHOLE jest suite, so a suite that
 * is RED on the defective tree would turn the release gate RED -- a CI gate
 * and a defect detector are different instruments.)
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT DO
 *
 * It asserts no correct behaviour.  Each repair is a product decision:
 *   F1/F2 -- one `db.transaction` around both writes; or validate the ids
 *            against `configs` before writing anything (404 for the unknown
 *            one); or compensate with a delete in the catch.  Three different
 *            contracts about the response body and the status code.
 *   F3    -- should a row that never ran be listed at all?  Is PENDING a
 *            legitimate "aborted" state, or does it need a terminal FAILED?
 *   F4    -- is there a delete/cancel route for evaluations, or is the only
 *            cleanup the database?
 *   F5    -- should a failed POST clear the task slot?  (r473 measured that
 *            `clear()` has zero production callers.)
 * All are recorded father-gated.
 *
 * HARNESS NOTES (all measured on this file)
 *
 * 1. The engine is stubbed at the module boundary; `run()` records its call
 *    synchronously, because F4 needs the CALL COUNT (0 for a failed POST, 1
 *    for a valid one) and a real run() would make adapter network calls.
 * 2. The websocket sender is a no-op for the same reason.
 * 3. `taskManager.clear()` IS called in beforeEach: the task slot is a module
 *    singleton and a leftover task makes later POSTs answer 400
 *    "Another evaluation is running" (r475's beforeEach says the same).
 * 4. `resetDatabase()` wipes evaluations / evaluation_configs / configs /
 *    users and re-inserts the admin user, so every count below is a count of
 *    the ONE request it describes.
 * 5. No credential is ever printed or asserted; the fixture key is an opaque
 *    placeholder.
 */
import express, { Express } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import evaluationRoutes from '../src/web/routes/evaluations';
import configsRoutes from '../src/web/routes/configs';
import { resetDatabase, initAdminUser, getDatabase } from '../src/web/db/database';
import { getJwtSecret } from '../src/web/config';
import { taskManager } from '../src/web/engine/task';

type RunCall = { evaluationId: string };

jest.mock('../src/web/engine/evaluator', () => ({
  EvaluatorEngine: jest.fn().mockImplementation(() => ({
    run: (evaluationId: string) => {
      (globalThis as any).__r571RunCalls.push({ evaluationId });
      return Promise.resolve();
    },
  })),
  logEvaluationError: jest.fn(),
}));

jest.mock('../src/web/websocket', () => ({
  getWSSender: jest.fn().mockReturnValue(() => {}),
}));

const db = () => getDatabase();
const runCalls = (): RunCall[] => (globalThis as any).__r571RunCalls as RunCall[];
const one = <T>(sql: string, ...args: unknown[]): T => db().prepare(sql).get(...args) as T;
const all = <T>(sql: string, ...args: unknown[]): T[] => db().prepare(sql).all(...args) as T[];

/** Count `token` occurrences in every .ts file under src/ (comment-stripped). */
function censusInSrc(token: string): Array<{ file: string; count: number }> {
  const root = join(__dirname, '..', 'src');
  const out: Array<{ file: string; count: number }> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!name.endsWith('.ts')) continue;
      const src = readFileSync(full, 'utf8');
      const hits = src.split(token).length - 1;
      if (hits > 0) out.push({ file: full.slice(root.length + 1), count: hits });
    }
  };
  walk(root);
  return out;
}

describe('r571 -- the failed POST leaves an evaluation row behind (no transaction)', () => {
  let app: Express;
  let uid: number;
  let token: string;
  const KEY = 'sk-placeholder-not-a-real-key';

  const insertConfig = (name: string): number => {
    const row = db()
      .prepare(
        "INSERT INTO configs (user_id, name, type, endpoint, api_key, model, is_active) VALUES (?, ?, 'openai', ?, ?, 'gpt-4', 1)",
      )
      .run(uid, name, 'https://a.example/v1', KEY);
    return row.lastInsertRowid as number;
  };

  const post = (body: Record<string, unknown>) =>
    request(app).post('/api/evaluations').set('Authorization', `Bearer ${token}`).send(body);

  const postIds = (ids: unknown[]) => post({ config_ids: ids, dialogue: true, coding: false });

  const evalCount = () => one<{ n: number }>('SELECT COUNT(*) AS n FROM evaluations').n;
  const linkCount = () => one<{ n: number }>('SELECT COUNT(*) AS n FROM evaluation_configs').n;
  const evalRows = () =>
    all<{ id: string; user_id: number; status: string }>(
      'SELECT id, user_id, status FROM evaluations ORDER BY created_at ASC, id ASC',
    );

  beforeAll(() => {
    initAdminUser();
    app = express();
    app.use(express.json());
    app.use('/api/configs', configsRoutes);
    app.use('/api/evaluations', evaluationRoutes);
  });

  beforeEach(() => {
    (globalThis as any).__r571RunCalls = [];
    resetDatabase();
    taskManager.clear();
    uid = one<{ id: number }>('SELECT id FROM users WHERE username = ?', 'admin').id;
    token = jwt.sign({ userId: uid, username: 'admin' }, getJwtSecret(), { expiresIn: '24h' });
  });

  // ── F1/F2: the orphan row ────────────────────────────────────────────────

  it('arm A: a failed POST answers 400 and still leaves ONE evaluation row with status PENDING', async () => {
    const cfg = insertConfig('A-model');
    const res = await postIds([cfg, 9999]);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('FOREIGN KEY constraint failed');

    expect(evalCount()).toBe(1);
    expect(evalRows()).toHaveLength(1);
    expect(evalRows()[0].status).toBe('PENDING');
    expect(evalRows()[0].user_id).toBe(uid);
  });

  it('arm B: the orphan carries its partial link -- it looks like a complete one-config evaluation', async () => {
    const cfg = insertConfig('A-model');
    const res = await postIds([cfg, 9999]);
    expect(res.status).toBe(400);

    const orphanId = evalRows()[0].id;
    const links = all<{ config_id: number }>(
      'SELECT config_id FROM evaluation_configs WHERE evaluation_id = ?',
      orphanId,
    ).map(r => r.config_id);
    expect(links).toEqual([cfg]);
    expect(linkCount()).toBe(1);
    // ...and the one id that FAILED the constraint left no link (its own
    // statement rolled back -- this is the half r475 asserted).
    expect(
      one<{ n: number }>('SELECT COUNT(*) AS n FROM evaluation_configs WHERE config_id = ?', 9999).n,
    ).toBe(0);
  });

  it('arm C: the orphan is served by all three read paths (list, detail, results)', async () => {
    const cfg = insertConfig('A-model');
    const res = await postIds([cfg, 9999]);
    expect(res.status).toBe(400);
    const orphanId = evalRows()[0].id;

    const list = await request(app).get('/api/evaluations').set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect(list.body.map((e: { id: string }) => e.id)).toContain(orphanId);
    const listed = list.body.find((e: { id: string }) => e.id === orphanId);
    expect(listed.status).toBe('PENDING');
    expect(listed.config_names).toBe('A-model');

    const detail = await request(app)
      .get(`/api/evaluations/${orphanId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(detail.status).toBe(200);
    expect(detail.body.status).toBe('PENDING');

    const results = await request(app)
      .get(`/api/evaluations/${orphanId}/results`)
      .set('Authorization', `Bearer ${token}`);
    expect(results.status).toBe(200);
    expect(results.body.results).toHaveLength(1);
    expect(results.body.results[0].config).toEqual({ id: cfg, name: 'A-model', type: 'openai' });
    expect(results.body.results[0].total_score).toBe(0);
  });

  it('arm D: with the unknown id FIRST the row is still written and links are ZERO', async () => {
    const cfg = insertConfig('B-model');
    const res = await postIds([9999, cfg]);

    expect(res.status).toBe(400);
    // The row lands before the loop even starts, so this is not a partial-link
    // artefact: it is the evaluations INSERT committing on its own.
    expect(evalCount()).toBe(1);
    expect(evalRows()[0].status).toBe('PENDING');
    expect(linkCount()).toBe(0);
  });

  it('arm E: the task slot is left holding a PENDING task whose configs name a missing id', async () => {
    const cfg = insertConfig('A-model');
    const res = await postIds([cfg, 9999]);
    expect(res.status).toBe(400);

    const task = taskManager.getCurrentTask();
    expect(task).not.toBeNull();
    expect(task!.status).toBe('PENDING');
    expect(task!.configs).toEqual([cfg, 9999]);
    expect(task!.id).toBe(evalRows()[0].id);
  });

  // ── F4: the orphan can never move, and cannot be deleted ────────────────

  it('arm F: the engine never runs, and the only status writer is engine.run', async () => {
    const cfg = insertConfig('A-model');
    const res = await postIds([cfg, 9999]);
    expect(res.status).toBe(400);

    expect(runCalls()).toHaveLength(0);
    expect(evalRows()[0].status).toBe('PENDING');

    // The only production writers of evaluations.status are the engine's
    // UPDATE statements -- so a row the engine never saw has no exit.
    const writers = censusInSrc('UPDATE evaluations SET status');
    expect(writers.length).toBeGreaterThan(0);
    expect(writers.every(w => w.file === 'web/engine/evaluator.ts')).toBe(true);
  });

  it('arm G: there is no delete route for an evaluation, and the row survives the attempt', async () => {
    const cfg = insertConfig('A-model');
    const res = await postIds([cfg, 9999]);
    expect(res.status).toBe(400);
    const orphanId = evalRows()[0].id;

    const del = await request(app)
      .delete(`/api/evaluations/${orphanId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(del.status).toBe(404);
    expect(evalCount()).toBe(1);

    const routeSrc = readFileSync(join(__dirname, '../src/web/routes/evaluations.ts'), 'utf8');
    expect(routeSrc).not.toContain('router.delete');
    expect(routeSrc).not.toContain('router.put');
  });

  it('arm H: a later valid POST succeeds and the orphan stays -- orphans accumulate', async () => {
    const cfg = insertConfig('A-model');
    expect((await postIds([cfg, 9999])).status).toBe(400);
    const orphanId = evalRows()[0].id;

    const next = await postIds([cfg]);
    expect(next.status).toBe(200);
    expect(next.body.status).toBe('PENDING');
    expect(next.body.evaluation_id).not.toBe(orphanId);

    expect(evalCount()).toBe(2);
    const orphan = evalRows().find(e => e.id === orphanId)!;
    expect(orphan.status).toBe('PENDING');
    expect(runCalls()).toEqual([{ evaluationId: next.body.evaluation_id }]);
  });

  // ── F1: the source shape and the false comment ──────────────────────────

  it('arm I: src/ has exactly one db.transaction site, in the test-reset helper, and the route has none', () => {
    const sites = censusInSrc('db.transaction');
    expect(sites.length).toBeGreaterThan(0); // positive control: the scanner sees the token
    expect(sites).toEqual([{ file: 'web/db/database.ts', count: 1 }]);

    const routeSrc = readFileSync(join(__dirname, '../src/web/routes/evaluations.ts'), 'utf8');
    expect(routeSrc).not.toContain('transaction');
    expect(routeSrc).not.toContain('ROLLBACK');
    expect(routeSrc).not.toContain('BEGIN');
  });

  it('arm J: r475 arm 4 says the evaluations row was rolled back; it was not, and its assertion cannot see it', async () => {
    const cfg = insertConfig('A-model');
    const missing = 9999;

    // The claim, verbatim from the pre-existing suite that looked at this path.
    const r475 = readFileSync(
      join(__dirname, 'web/r475-cross-tenant-config-ids.test.ts'),
      'utf8',
    );
    expect(r475).toContain('no evaluation row was left behind by the aborted transaction');

    const res = await postIds([cfg, missing]);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('FOREIGN KEY constraint failed');

    // What r475 asserts: zero links for the missing id -> TRUE.
    expect(
      one<{ n: number }>('SELECT COUNT(*) AS n FROM evaluation_configs WHERE config_id = ?', missing).n,
    ).toBe(0);
    // What its comment claims: no evaluation row -> FALSE.
    expect(evalCount()).toBe(1);
  });

  // ── CONTROLS ────────────────────────────────────────────────────────────

  it('arm K: the route DOES validate shape before writing -- empty / non-array body leaves nothing', async () => {
    expect((await postIds([])).status).toBe(400);
    expect(evalCount()).toBe(0);
    expect(linkCount()).toBe(0);
    expect(taskManager.getCurrentTask()).toBeNull();

    expect((await post({ config_ids: 'not-an-array', dialogue: true })).status).toBe(400);
    expect(evalCount()).toBe(0);
    expect(taskManager.getCurrentTask()).toBeNull();

    expect((await post({ config_ids: [1], dialogue: false, coding: false })).status).toBe(400);
    expect(evalCount()).toBe(0);
  });

  it('arm L: a valid POST writes one row, one link, and calls the engine exactly once', async () => {
    const cfg = insertConfig('A-model');
    const res = await postIds([cfg]);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('PENDING');
    expect(evalCount()).toBe(1);
    expect(linkCount()).toBe(1);
    expect(evalRows()[0].status).toBe('PENDING');
    expect(runCalls()).toEqual([{ evaluationId: res.body.evaluation_id }]);
  });

  it('arm M: the guard on this path is SQLite\'s FK, and it is ON -- not a product validation', async () => {
    const pragma = db().pragma('foreign_keys') as Array<{ foreign_keys: number }>;
    expect(pragma[0].foreign_keys).toBe(1);

    const cfg = insertConfig('A-model');
    const res = await postIds([cfg, 9999]);
    expect(res.status).toBe(400);
    // SQLite's own wording, not a product error string.
    expect(res.body.error).toBe('FOREIGN KEY constraint failed');
    // And the FK is satisfied by ANY existing config row -- it checks
    // existence, not ownership (that is r475's subject, pinned there).
    const foreign = one<{ n: number }>('SELECT COUNT(*) AS n FROM configs WHERE id = ?', cfg).n;
    expect(foreign).toBe(1);
  });
});
