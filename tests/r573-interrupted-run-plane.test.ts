/**
 * R573 -- the INTERRUPTED-RUN plane (llm-benchmark, web).
 *
 * R571 asked what a FAILED POST leaves behind (a PENDING row, no transaction).
 * R473 asked about the in-memory task object's dead members.  R486 asked what
 * duplicate config ids do.  All three ASSUME the engine's own row lifecycle
 * reaches a terminal state.  This suite asks the question none of them can:
 *
 *     A run that was RUNNING when the process died -- what does the product
 *     say about it afterwards?
 *
 * THE DEFECT (all MEASURED against two real servers: a spawned `ts-node
 * src/web/server.ts` child, a real SQLite file shared across the restart, and
 * a real local HTTP mock standing in for the vendor API):
 *
 *   F1  SIGTERM MID-RUN LEAVES THE ROW `RUNNING` FOREVER.
 *       `src/web/server.ts:202` registers a `process.on('SIGINT')` handler and
 *       NOTHING for SIGTERM -- and SIGTERM is what `docker stop` sends (the
 *       repo ships a Dockerfile + docker-compose with `restart: unless-stopped`).
 *       The child dies with signalCode SIGTERM, the log has no "Shutting down",
 *       and the evaluations row keeps `status='RUNNING'`, `completed_at=NULL`.
 *
 *   F2  A RESTART DOES NOT RECONCILE ANYTHING.
 *       Booting a second server against the same database file leaves the row
 *       exactly as it was -- still RUNNING after the boot banner, still RUNNING
 *       three seconds later.  There is no boot sweeper: `src/web/` contains
 *       ZERO occurrences of lease / heartbeat / reconcile / orphan / sweep /
 *       stale (comment-stripped).
 *
 *   F3  THE "ONE AT A TIME" GUARD LIVES IN RAM.
 *       `TaskManager.startTask()` gates on `this.currentTask.status === 'RUNNING'`
 *       -- an in-memory singleton that a restart resets to null.  Measured: after
 *       the restart a NEW POST answers 200 and the database then holds TWO rows
 *       with status='RUNNING' at the same time.  The DB cannot see the invariant.
 *
 *   F4  PARTIAL RESULTS ARE SERVED AND RANKED AS IF THEY WERE THE ANSWER.
 *       GET /api/evaluations/:id/results answers 200 for the dead run: one
 *       ranked block, `total_score: 70`, `question_results` of length 1 out of
 *       the 13 dialogue questions the run was configured for.  The results
 *       handler never reads `evaluation.status` (census arm D), so a run that
 *       got through 1/13 questions is rendered identically to a finished one.
 *
 *   F5  EVEN THE HANDLED SIGNAL WRITES NO TERMINAL STATUS.
 *       SIGINT DOES run the handler (`Shutting down...` in the log, exit code 0,
 *       closeDatabase() called) -- and the row is STILL `RUNNING`, because the
 *       handler writes nothing but closes the database.  So the graceful path
 *       and the abrupt path land on the same state.
 *
 *   F6  `started_at` IS WRITTEN ONCE AND NEVER COMPARED.
 *       Census (comment-stripped, src/): `started_at` occurs in exactly two
 *       places -- the DDL column and the single `UPDATE ... started_at=...` in
 *       web/engine/evaluator.ts.  No reader anywhere compares it to a clock, so
 *       there is no age at which a stuck run becomes visibly stuck.
 *
 *   F7  THE DOCS PROMISE PERSISTENCE ACROSS RESTARTS AND THE VOCABULARY HAS NO
 *       WORD FOR "INTERRUPTED".  README.md:166 / README.en.md:166 say
 *       "SQLite 持久化所有配置和结果 — 容器重启不丢失" / "survives container
 *       restarts".  The status union (task.ts:8) is
 *       PENDING|RUNNING|COMPLETED|FAILED|CANCELLED -- no interrupted state,
 *       and nothing at boot writes any terminal at all.
 *
 * HOUSE STYLE (shared with R571 / R556 / R553 / R551): every arm PINS the
 * observed defective behaviour, so the suite is GREEN on the defective tree and
 * a REPAIR flips the corresponding arm RED.  That is the kill signal.
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT DO
 *
 * It asserts no correct behaviour.  Each repair is a product decision:
 *   F1/F5 -- should SIGTERM be handled (and should the in-flight row be
 *            marked FAILED/INTERRUPTED, or left for a reconciler)?
 *   F2    -- should boot reconcile at all, and with what terminal state? (A
 *            row that never ran is not the same object as one that got 1/13
 *            questions in.)
 *   F3    -- is "one at a time" a per-process property or a database
 *            invariant?  Today it is the former and the docs never say so.
 *   F4    -- should partial results be served at all, or gated on status?
 * All recorded father-gated.
 *
 * HARNESS NOTES (all measured on this file)
 *
 * 1. TWO REAL SERVERS, ONE DATABASE FILE.  The restart is a real child
 *    process: the first child is killed with SIGTERM (what `docker stop`
 *    sends) and a second child is booted against the same DB_PATH.  No module
 *    is re-imported to fake it.
 * 2. THE MOCK UPSTREAM IS A LOCAL http SERVER.  Its first request answers
 *    immediately (the control run, which must reach COMPLETED) and every
 *    request after that is HELD OPEN -- so the second run is genuinely
 *    mid-flight when the signal lands, not stuck before the first call.
 * 3. THE PORT IS ALLOCATED, not hardcoded (a hardcoded port is a shared
 *    resource -- r498c's note).
 * 4. THE BOOT BANNER (`URL:`) IS THE READINESS SIGNAL, not a sleep; the first
 *    boot under ts-node can be slow, so the deadline is 240s (r498c does the
 *    same).  A warm-up GET /api/health absorbs lazy init.
 * 5. NO CREDENTIAL IS EVER PRINTED OR ASSERTED.  The fixture api_key is an
 *    opaque placeholder.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { spawn, ChildProcess } from 'child_process';
import http from 'http';
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

const REPO = path.join(__dirname, '..');
const ROUTE_FILE = 'src/web/routes/evaluations.ts';
const SERVER_FILE = 'src/web/server.ts';

// ───────────────────────────────────────────── harness helpers

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const p = addr && typeof addr === 'object' ? addr.port : 0;
      probe.close(() => resolve(p));
    });
  });
}

interface RawResponse {
  status: number;
  headers: string;
  body: string;
  json: any;
}

function rawRequest(
  port: number,
  method: string,
  p: string,
  body = '',
  token: string | null = null,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const head =
      `${method} ${p} HTTP/1.1\r\n` +
      `Host: 127.0.0.1\r\n` +
      `Connection: close\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      (token ? `Authorization: Bearer ${token}\r\n` : '') +
      (body ? 'Content-Type: application/json\r\n' : '') +
      `\r\n`;
    const sock = net.connect(port, '127.0.0.1', () => sock.write(head + body));
    const chunks: Buffer[] = [];
    sock.on('data', (d) => chunks.push(d as Buffer));
    sock.on('error', reject);
    sock.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const idx = text.indexOf('\r\n\r\n');
      const headers = idx >= 0 ? text.slice(0, idx) : text;
      const payload = idx >= 0 ? text.slice(idx + 4) : '';
      const m = headers.match(/^HTTP\/1\.[01] (\d{3})/);
      let json: any = null;
      try {
        json = JSON.parse(payload);
      } catch {
        /* not json */
      }
      resolve({ status: m ? parseInt(m[1], 10) : 0, headers, body: payload, json });
    });
  });
}

async function waitFor(pred: () => boolean | Promise<boolean>, ms: number, why: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('R573-HARNESS: timeout waiting for ' + why);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ServerChild {
  child: ChildProcess;
  port: number;
  log: () => string;
}

async function boot(dbPath: string, port?: number): Promise<ServerChild> {
  const p = port ?? (await allocatePort());
  const child = spawn(path.join(REPO, 'node_modules', '.bin', 'ts-node'), ['src/web/server.ts'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(p),
      DB_PATH: dbPath,
      TS_NODE_TRANSPILE_ONLY: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', (d) => (log += d.toString()));
  child.stderr?.on('data', (d) => (log += d.toString()));

  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline && !/URL:/.test(log)) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('R573-HARNESS: server exited before the banner: ' + log.slice(-800));
    }
    await sleep(150);
  }
  if (!/URL:/.test(log)) throw new Error('R573-HARNESS: no boot banner in 240s: ' + log.slice(-800));

  // Warm-up: the first request pays for lazy init.
  await rawRequest(p, 'GET', '/api/health');
  return { child, port: p, log: () => log };
}

async function stop(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill(signal);
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* gone */
      }
      resolve();
    }, 8000);
    t.unref();
    child.once('exit', () => resolve());
  });
}

// ───────────────────────────────────────────── source census helpers

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...srcFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** Remove // line comments and /* block *\/ comments, keeping newlines. */
function stripComments(src: string): string {
  const noBlock = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return noBlock
    .split('\n')
    .map((line) => {
      const i = line.indexOf('//');
      return i >= 0 ? line.slice(0, i) : line;
    })
    .join('\n');
}

function countInSrc(token: string, opts: { onlyUnderWeb?: boolean } = {}): Array<{ file: string; count: number }> {
  const root = path.join(REPO, 'src');
  const out: Array<{ file: string; count: number }> = [];
  for (const f of srcFiles(root)) {
    const rel = path.relative(root, f);
    if (opts.onlyUnderWeb && !rel.startsWith('web' + path.sep)) continue;
    const text = stripComments(fs.readFileSync(f, 'utf8'));
    const hits = text.split(token).length - 1;
    if (hits > 0) out.push({ file: rel, count: hits });
  }
  return out;
}

describe('R573 -- a RUNNING evaluation outlives the process that was running it', () => {
  let child1: ServerChild;
  let child2: ServerChild | null = null;
  let mockServer: http.Server;
  let mockPort = 0;
  let dbPath = '';
  let tmpDir = '';
  let token = '';
  let configId = 0;

  let completedEvaluationId = '';
  let deadEvaluationId = '';

  let mockHits = 0;
  let mockMode: 'fast' | 'hold' = 'fast';
  let heldInThisMode = 0;
  const heldResponses: http.ServerResponse[] = [];

  const db = (): Database.Database => new Database(dbPath, { readonly: true });
  const evalRow = (id: string): any => {
    const d = db();
    try {
      return d.prepare('SELECT * FROM evaluations WHERE id=?').get(id);
    } finally {
      d.close();
    }
  };
  const resultCount = (id: string): number => {
    const d = db();
    try {
      return (d.prepare('SELECT COUNT(*) AS n FROM results WHERE evaluation_id=?').get(id) as any).n;
    } finally {
      d.close();
    }
  };
  const runningCount = (): number => {
    const d = db();
    try {
      return (d.prepare("SELECT COUNT(*) AS n FROM evaluations WHERE status='RUNNING'").get() as any).n;
    } finally {
      d.close();
    }
  };

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r573-'));
    dbPath = path.join(tmpDir, 'probe.db');

    // Mock upstream: first request answers, everything after is held open.
    mockPort = await allocatePort();
    mockServer = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        mockHits++;
        if (mockMode === 'fast') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'operation ok' } }] }));
        } else if (heldInThisMode++ === 0) {
          // The FIRST call in hold mode is answered so that the run can reach
          // RUNNING with one stored result; every later call is held open.
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'operation ok' } }] }));
        } else {
          heldResponses.push(res); // never answers -- the run stays in flight
        }
      });
    });
    await new Promise<void>((r) => mockServer.listen(mockPort, '127.0.0.1', () => r()));

    child1 = await boot(dbPath, undefined);

    const login = await rawRequest(
      child1.port,
      'POST',
      '/api/auth/login',
      JSON.stringify({ username: 'admin', password: 'admin123' }),
    );
    if (login.status !== 200) throw new Error('R573-HARNESS: login failed ' + login.status);
    token = login.json.token;

    const cfg = await rawRequest(
      child1.port,
      'POST',
      '/api/configs',
      JSON.stringify({
        name: 'r573-cfg',
        type: 'openai',
        endpoint: `http://127.0.0.1:${mockPort}/v1`,
        api_key: 'sk-placeholder-key',
        model: 'm',
      }),
      token,
    );
    if (cfg.status !== 200) throw new Error('R573-HARNESS: config create failed ' + cfg.body);
    configId = cfg.json.id;

    // ── CONTROL RUN: the engine survives, so the terminal writer works.
    const fast = await rawRequest(
      child1.port,
      'POST',
      '/api/evaluations',
      JSON.stringify({ config_ids: [configId], dialogue: true, coding: false }),
      token,
    );
    if (fast.status !== 200) throw new Error('R573-HARNESS: control POST failed ' + fast.body);
    completedEvaluationId = fast.json.evaluation_id;
    await waitFor(
      () => {
        const r = evalRow(completedEvaluationId);
        return !!r && r.status === 'COMPLETED';
      },
      90_000,
      'control run to reach COMPLETED',
    );

    // ── THE RUN UNDER TEST: now the upstream holds, so the run stays in flight.
    mockMode = 'hold';
    const post = await rawRequest(
      child1.port,
      'POST',
      '/api/evaluations',
      JSON.stringify({ config_ids: [configId], dialogue: true, coding: false }),
      token,
    );
    if (post.status !== 200) throw new Error('R573-HARNESS: subject POST failed ' + post.body);
    deadEvaluationId = post.json.evaluation_id;

    await waitFor(
      () => {
        const r = evalRow(deadEvaluationId);
        // RUNNING, one result stored, AND the next upstream call is already
        // held open -- so the process really is interrupted mid-flight.
        return !!r && r.status === 'RUNNING' && resultCount(deadEvaluationId) >= 1 && heldResponses.length >= 1;
      },
      90_000,
      'subject run RUNNING with one stored result and an in-flight upstream call',
    );
  }, 300_000);

  afterAll(async () => {
    for (const c of [child1, child2]) {
      if (c) await stop(c.child, 'SIGKILL');
    }
    for (const r of heldResponses) {
      try {
        r.destroy();
      } catch {
        /* gone */
      }
    }
    if (mockServer) await new Promise<void>((r) => mockServer.close(() => r()));
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  // ── CONTROLS

  it('control K: when the engine SURVIVES, the run reaches COMPLETED with a completed_at -- the terminal writer exists', () => {
    const row = evalRow(completedEvaluationId);
    expect(row.status).toBe('COMPLETED');
    expect(row.completed_at).toBeTruthy();
    expect(row.started_at).toBeTruthy();
  });

  it('control L: the mock upstream really received the in-flight request (non-vacuity)', () => {
    // 13 dialogue questions for the control run, then the first call of the
    // subject run is answered and a later one is held open.
    expect(mockHits).toBeGreaterThan(13);
    expect(heldInThisMode).toBeGreaterThanOrEqual(2);
    expect(heldResponses.length).toBeGreaterThanOrEqual(1);
    const row = evalRow(deadEvaluationId);
    expect(row.status).toBe('RUNNING');
    expect(row.completed_at).toBeNull();
    expect(resultCount(deadEvaluationId)).toBeGreaterThanOrEqual(1);
  });

  // ── F1: SIGTERM (what `docker stop` sends) leaves the row RUNNING

  it('arm A: SIGTERM mid-run leaves the row RUNNING with completed_at NULL, and the process dies with no shutdown path', async () => {
    const before = evalRow(deadEvaluationId);
    expect(before.status).toBe('RUNNING');
    expect(before.completed_at).toBeNull();

    await stop(child1.child, 'SIGTERM');

    expect(child1.child.signalCode).toBe('SIGTERM');
    expect(child1.log()).not.toMatch(/Shutting down/);

    const after = evalRow(deadEvaluationId);
    expect(after.status).toBe('RUNNING');
    expect(after.completed_at).toBeNull();

    // And nothing reconciles it after the process is gone.
    await sleep(500);
    expect(evalRow(deadEvaluationId).status).toBe('RUNNING');
  }, 60_000);

  // ── F2: a restart reconciles nothing

  it('arm B: a second server on the same database leaves the dead run RUNNING -- there is no boot reconciler', async () => {
    child2 = await boot(dbPath, undefined);
    const login2 = await rawRequest(
      child2.port,
      'POST',
      '/api/auth/login',
      JSON.stringify({ username: 'admin', password: 'admin123' }),
    );
    expect(login2.status).toBe(200);
    token = login2.json.token;

    const detail = await rawRequest(child2.port, 'GET', `/api/evaluations/${deadEvaluationId}`, '', token);
    expect(detail.status).toBe(200);
    expect(detail.json.status).toBe('RUNNING');
    expect(detail.json.completed_at).toBeNull();

    // Give any async/lazy startup work time to run, then re-read.
    await sleep(3000);
    const later = await rawRequest(child2.port, 'GET', `/api/evaluations/${deadEvaluationId}`, '', token);
    expect(later.json.status).toBe('RUNNING');

    const list = await rawRequest(child2.port, 'GET', '/api/evaluations', '', token);
    expect(list.status).toBe(200);
    const listed = list.json.find((e: any) => e.id === deadEvaluationId);
    expect(listed.status).toBe('RUNNING');
  }, 300_000);

  // ── F3: the one-at-a-time guard is RAM-only -> two RUNNING rows

  it('arm C: after the restart a NEW POST is accepted, and the database then holds TWO RUNNING rows at once', async () => {
    expect(child2).not.toBeNull();
    const fresh = await rawRequest(
      child2!.port,
      'POST',
      '/api/evaluations',
      JSON.stringify({ config_ids: [configId], dialogue: true, coding: false }),
      token,
    );
    expect(fresh.status).toBe(200);
    expect(fresh.json.status).toBe('PENDING');
    expect(fresh.json.evaluation_id).not.toBe(deadEvaluationId);

    // The new run starts while the dead one is still RUNNING.
    await waitFor(() => evalRow(fresh.json.evaluation_id).status === 'RUNNING', 60_000, 'new run RUNNING');
    expect(runningCount()).toBe(2);

    const ids = (() => {
      const d = db();
      try {
        return (d.prepare("SELECT id FROM evaluations WHERE status='RUNNING' ORDER BY created_at").all() as any[]).map(
          (r) => r.id,
        );
      } finally {
        d.close();
      }
    })();
    expect(ids).toContain(deadEvaluationId);
  }, 120_000);

  // ── F4: partial results are served and ranked

  it('arm D: the partial results of the dead run are served as a ranked block, and the handler never reads status', async () => {
    expect(child2).not.toBeNull();
    const res = await rawRequest(child2!.port, 'GET', `/api/evaluations/${deadEvaluationId}/results`, '', token);
    expect(res.status).toBe(200);
    expect(res.json.evaluation.status).toBe('RUNNING');

    const block = res.json.results[0];
    expect(block.rank).toBe(1);
    expect(block.config.id).toBe(configId);
    expect(block.total_score).toBe(70); // scoreDialogue on "operation ok" -> 50+20
    expect(block.dialogue_score).toBe(70);
    expect(block.question_results.length).toBe(1); // 1 of 13 dialogue questions
    expect(block.question_results[0].question_id).toBe('dial-fact-001');

    // The results handler has no status gate: `evaluation` is fetched, then only
    // its existence is checked.
    const routeSrc = stripComments(fs.readFileSync(path.join(REPO, ROUTE_FILE), 'utf8'));
    expect(routeSrc).not.toMatch(/evaluation\.status/);
    expect(routeSrc).not.toMatch(/\.status\s*[!=]==?\s*['"]RUNNING/);
  });

  // ── F5: the handled signal (SIGINT) also leaves RUNNING

  it('arm E: SIGINT runs the shutdown handler ("Shutting down", exit 0) and still writes no terminal status', async () => {
    expect(child2).not.toBeNull();
    await stop(child2!.child, 'SIGINT');

    expect(child2!.child.exitCode).toBe(0);
    expect(child2!.log()).toMatch(/Shutting down/);

    // Both rows -- the dead one and the one that was RUNNING at SIGINT -- are RUNNING.
    expect(evalRow(deadEvaluationId).status).toBe('RUNNING');
    expect(runningCount()).toBe(2);

    const routeSrc = stripComments(fs.readFileSync(path.join(REPO, ROUTE_FILE), 'utf8'));
    expect(routeSrc).not.toMatch(/interrupted|INTERRUPTED/);
  }, 60_000);

  // ── F6: no lease / heartbeat / reconcile vocabulary; started_at never compared

  it('arm F: src/web has zero lease/heartbeat/reconcile vocabulary, no SIGTERM handler, and started_at is write-only', () => {
    for (const token of ['lease', 'heartbeat', 'reconcile', 'sweeper', 'orphan']) {
      const hits = countInSrc(token, { onlyUnderWeb: true });
      expect(hits).toEqual([]);
    }

    const sigterm = countInSrc('SIGTERM');
    expect(sigterm).toEqual([]);
    const sigint = countInSrc('SIGINT');
    expect(sigint.length).toBeGreaterThan(0);
    expect(sigint.every((h) => h.file === path.join('web', 'server.ts'))).toBe(true);

    // started_at: the DDL column + exactly one writer, and zero comparisons.
    const startedAt = countInSrc('started_at');
    expect(startedAt).toEqual([
      { file: path.join('web', 'db', 'database.ts'), count: 1 },
      { file: path.join('web', 'engine', 'evaluator.ts'), count: 1 },
    ]);
    const routeSrc = stripComments(fs.readFileSync(path.join(REPO, ROUTE_FILE), 'utf8'));
    expect(routeSrc).not.toMatch(/started_at/);
  });

  // ── F7: docs promise restart persistence; the vocabulary has no "interrupted"

  it('arm G: a status union with no "interrupted" state, and the docs that promise restart persistence', () => {
    const taskSrc = stripComments(fs.readFileSync(path.join(REPO, 'src/web/engine/task.ts'), 'utf8'));
    expect(taskSrc).toMatch(/status: 'PENDING' \| 'RUNNING' \| 'COMPLETED' \| 'FAILED' \| 'CANCELLED'/);
    expect(taskSrc).not.toMatch(/INTERRUPTED/);

    const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
    expect(readme).toMatch(/SQLite 持久化所有配置和结果，容器重启不丢失/);
    const readmeEn = fs.readFileSync(path.join(REPO, 'README.en.md'), 'utf8');
    expect(readmeEn).toMatch(/survives container restarts/);

    // The server has no boot-time evaluation query at all: it only mounts the
    // router.  The table is SELECTed in exactly one place -- the route file.
    const serverSrc = stripComments(fs.readFileSync(path.join(REPO, SERVER_FILE), 'utf8'));
    expect(serverSrc).not.toMatch(/(FROM|UPDATE|INSERT INTO|DELETE FROM)\s+evaluations/);
    expect(serverSrc).toMatch(/app\.use\('\/api\/evaluations'/);

    const readers = countInSrc('FROM evaluations');
    expect(readers.map((h) => h.file).sort()).toEqual([
      path.join('web', 'db', 'database.ts'),
      path.join('web', 'routes', 'evaluations.ts'),
    ]);
    // database.ts's mentions are the DDL and the test-reset wipe, not a boot query.
    const dbSrc = stripComments(fs.readFileSync(path.join(REPO, 'src/web/db/database.ts'), 'utf8'));
    expect(dbSrc).not.toMatch(/SELECT[^;]*FROM evaluations/);
  });
});
