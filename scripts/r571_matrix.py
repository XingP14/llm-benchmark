#!/usr/bin/env python3
"""
R571 mutation matrix -- the FAILED-POST ORPHAN plane (llm-benchmark, web).

CONTROL STATE ON THE DEFECTIVE TREE (asserted, not inferred):
    A, B, C, D, E, F, G, H, I, J, K, L, M  ALL GREEN (13 arms).

House style (shared with R535 / R537 / R539 / R546 / R548 / R551 / R553 / R556):
every arm PINS the observed defective behaviour, so the suite is GREEN on
the defective tree and a REPAIR flips the corresponding arm RED.

What the matrix asks of every mutant: did the set of RED arms CHANGE, and
does the change match what the mutation is SUPPOSED to do?

MUTANTS
  M1  REAL REPAIR #1 -- wrap the evaluations INSERT + the link loop in one
      `db.transaction`.  Expected: every arm that asserts the orphan exists
      flips RED, plus the census arm I (the route now contains the word
      `transaction`).  K / L / M stay GREEN (shape validation and the valid
      path are untouched; SQLite's FK still raises its own message).
  M2  REAL REPAIR #2 (different shape) -- validate the config ids against
      `configs` BEFORE writing anything; an unknown id answers 404.  Killed
      by the same arms AND by M (the error message is no longer SQLite's).
      Two repair shapes must both die, or the suite measures one mechanism.
  M3  NEGATIVE CONTROL -- an inert comment in evaluations.ts.
  M4  NEGATIVE CONTROL #2 -- an inert comment in a DIFFERENT file (task.ts).
  M5  NEIGHBOUR FIX on a DIFFERENT plane -- the task slot is cleared in the
      catch (`taskManager.clear()`), so F5's poisoned slot is fixed and the
      orphan row is not.  Expected: ONLY arm E flips RED.  Scoped survivor.
  M6  FIX-SHAPED BUT NOT A REPAIR -- validate the ids into a local boolean
      and never use it.  Expected: NO arm flips.  The suite pins the EFFECT
      (a row that is actually written), not the presence of validation code.
  M7  HALF A REPAIR -- a transaction around the LINK LOOP only (the
      evaluations INSERT still commits on its own).  The orphan row survives
      but its links are rolled back.  Expected: arms that read the LINKS
      flip RED (B, and any arm that counts links through the orphan);
      arm A (the row itself) must STAY GREEN -- this is what tells the
      reader that the defect has two halves.
  M8  LOOKS LIKE A TRANSACTION, ROLLS BACK NOTHING -- `BEGIN` is issued in
      the route with no COMMIT and no ROLLBACK in the catch.  The row is
      still visible on the same connection, so the runtime arms stay GREEN;
      the census arm I (the route now literally contains `BEGIN`) flips RED.
      A suite with only runtime arms would score this a kill; with only
      census arms it would too.  Scoped survivor.

NOT-INJECTED / HARNESS are separate buckets and are reported, never folded
into a verdict.  A mutant that does not compile is a HARNESS, never a kill.

The driver snapshots bytes AND mtime of every owned file and restores both
on EVERY exit path, and PRE-FLIGHTS that the owned files are byte-identical
to HEAD (a matrix that measures a dirty tree reports a verdict about dirt).
"""

import hashlib
import json
import os
import re
import subprocess

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
SUITE = 'tests/r571-failed-post-orphan-plane.test.ts'
ROUTE = 'src/web/routes/evaluations.ts'
TASK = 'src/web/engine/task.ts'
OWNED = [ROUTE, TASK]

ARMS = {
    'A': 'a failed POST answers 400 and still leaves ONE evaluation row PENDING',
    'B': 'the orphan carries its partial link',
    'C': 'the orphan is served by all three read paths',
    'D': 'unknown id FIRST still writes the row, with ZERO links',
    'E': 'the task slot is left holding a PENDING task naming a missing id',
    'F': 'the engine never runs; the only status writer is engine.run',
    'G': 'no delete route; the row survives DELETE',
    'H': 'a later valid POST succeeds and the orphan stays',
    'I': 'src/ has exactly one db.transaction site, in the test-reset helper',
    'J': 'r475 arm 4 says the row was rolled back; it was not',
    'K': 'the route DOES validate shape before writing',
    'L': 'a valid POST writes one row, one link, and calls the engine once',
    'M': "the guard is SQLite's FK, and it is ON",
}
DEFECTIVE_CONTROL = {a: 'GREEN' for a in ARMS}


def _resolve_tool(name):
    """Resolve a tool from the TREE this script stands in (never `npx`)."""
    import importlib.util

    here = os.path.dirname(os.path.abspath(__file__))
    resolver = os.path.join(here, 'resolve_tool.py')
    if not os.path.exists(resolver):
        raise SystemExit('%s missing -- the driver resolves its toolchain from the tree it stands in.' % resolver)
    spec = importlib.util.spec_from_file_location('_resolve_tool_mod', resolver)
    if spec is None or spec.loader is None:
        raise SystemExit('cannot load the resolver at %s' % resolver)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.resolve_tool(name)


def md5(path):
    with open(path, 'rb') as f:
        return hashlib.md5(f.read()).hexdigest()


def stat_sig(path):
    st = os.stat(path)
    return (st.st_mtime_ns, st.st_mode)


def head_blob_md5(rel):
    proc = subprocess.run(['git', 'show', 'HEAD:' + rel], cwd=REPO, capture_output=True)
    if proc.returncode != 0:
        return None
    return hashlib.md5(proc.stdout).hexdigest()


class Snapshot:
    """Repo-owned snapshot (never /tmp -- it gets pruned)."""

    def __init__(self):
        self.files = {}

    def take(self, rel):
        path = os.path.join(REPO, rel)
        data = open(path, 'rb').read()
        self.files[rel] = (data, stat_sig(path))

    def restore(self):
        for rel, (data, sig) in self.files.items():
            path = os.path.join(REPO, rel)
            with open(path, 'wb') as f:
                f.write(data)
            os.utime(path, ns=(sig[0], sig[0]))
            os.chmod(path, sig[1])


def run_suite():
    jest = _resolve_tool('jest')
    out_path = os.path.join(REPO, '_tmp', 'r571_matrix_result.json')
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    if os.path.exists(out_path):
        os.remove(out_path)
    cmd = [jest, SUITE, '--no-coverage', '--runInBand', '--forceExit',
           '--json', '--outputFile', out_path]
    try:
        proc = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True, timeout=900)
    except subprocess.TimeoutExpired:
        return None, 'JEST_TIMEOUT'
    if not os.path.exists(out_path):
        return None, 'JEST_NO_OUTPUT: ' + (proc.stdout[-1500:] or '') + (proc.stderr[-1500:] or '')
    data = json.load(open(out_path))
    os.remove(out_path)

    suite_result = None
    for tr in data.get('testResults', []):
        if tr.get('name', '').endswith(SUITE):
            suite_result = tr
            break
    if suite_result is None:
        return None, 'SUITE_NOT_FOUND'
    if suite_result.get('status') == 'failed' and not suite_result.get('assertionResults'):
        return None, 'SUITE_DID_NOT_COMPILE: ' + (suite_result.get('message') or '')[:600]

    arms = {}
    for assertion in suite_result.get('assertionResults', []):
        title = assertion.get('title', '')
        m = re.search(r'arm ([A-Z][A-Z]?[0-9]?):', title)
        if not m:
            continue
        key = m.group(1)
        status = assertion.get('status')
        arms[key] = 'GREEN' if status == 'passed' else ('RED' if status == 'failed' else 'ABSENT')

    missing = [a for a in ARMS if a not in arms]
    if missing:
        return arms, 'ARMS_MISSING:' + ','.join(missing)
    if data.get('numFailedTests', 0) and data.get('numPassedTests', 0) == 0:
        return arms, 'ZERO_TESTS_RUN'

    harness_arms = []
    for assertion in suite_result.get('assertionResults', []):
        if assertion.get('status') != 'failed':
            continue
        msgs = ' '.join(str(fm) for fm in assertion.get('failureMessages', []))
        if 'R571-HARNESS' in msgs:
            mm = re.search(r'arm ([A-Z][A-Z]?[0-9]?):', assertion.get('title', ''))
            if mm:
                harness_arms.append(mm.group(1))
    if harness_arms:
        return arms, 'HARNESS_MODULE_LOAD:' + ','.join(sorted(set(harness_arms)))

    return arms, None


# ----------------------------------------------------------------- mutations

INSERT_BLOCK = """    db.prepare(`
      INSERT INTO evaluations (id, user_id, status, include_dialogue, include_coding, include_function_calling, include_long_context, include_multi_turn)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      evaluationId,
      req.userId,
      'PENDING',
      dialogue ? 1 : 0,
      coding ? 1 : 0,
      function_calling ? 1 : 0,
      long_context ? 1 : 0,
      multi_turn ? 1 : 0
    );
"""

LINK_BLOCK = """    // 关联配置
    for (const configId of config_ids) {
      db.prepare('INSERT INTO evaluation_configs (evaluation_id, config_id) VALUES (?, ?)')
        .run(evaluationId, configId);
    }
"""


def _route_edit(fn):
    p = os.path.join(REPO, ROUTE)
    src = open(p).read()
    out = fn(src)
    open(p, 'w').write(out)


def m1_real_repair_transaction(snap):
    """REAL REPAIR #1: both writes in one db.transaction."""

    def edit(src):
        assert src.count(INSERT_BLOCK) == 1, 'M1 insert anchor not unique (%d)' % src.count(INSERT_BLOCK)
        assert src.count(LINK_BLOCK) == 1, 'M1 link anchor not unique (%d)' % src.count(LINK_BLOCK)
        combined = INSERT_BLOCK + "\n" + LINK_BLOCK
        assert src.count(combined) == 1, 'M1 combined anchor not unique (%d)' % src.count(combined)
        wrapped = "    db.transaction(() => {\n" + combined + "    })();\n"
        return src.replace(combined, wrapped)

    _route_edit(edit)


def m2_real_repair_prevalidate(snap):
    """REAL REPAIR #2: validate ids against `configs` BEFORE any write."""

    def edit(src):
        anchor = """  try {
    const evaluationId = taskManager.startTask(
"""
        assert src.count(anchor) == 1, 'M2 anchor not unique (%d)' % src.count(anchor)
        guard = """  try {
    {
      const _db0 = getDatabase();
      for (const _cid of config_ids) {
        const _hit = _db0.prepare('SELECT id FROM configs WHERE id = ?').get(_cid);
        if (!_hit) {
          res.status(404).json({ error: 'Config ' + _cid + ' not found' });
          return;
        }
      }
    }
    const evaluationId = taskManager.startTask(
"""
        return src.replace(anchor, guard)

    _route_edit(edit)


def m3_negative_control_comment(snap):
    def edit(src):
        anchor = "// GET /api/evaluations/:id - 获取评测详情"
        assert src.count(anchor) == 1, 'M3 anchor not unique (%d)' % src.count(anchor)
        return src.replace(anchor, "// R571 negative control: an inert comment.\n" + anchor)

    _route_edit(edit)


def m4_negative_control_comment_other_file(snap):
    p = os.path.join(REPO, TASK)
    src = open(p).read()
    anchor = "export const taskManager = new TaskManager();"
    assert src.count(anchor) == 1, 'M4 anchor not unique (%d)' % src.count(anchor)
    open(p, 'w').write("// R571 negative control #2: an inert comment in a DIFFERENT file.\n" + src)


def m5_neighbour_fix_clear_task_slot(snap):
    """NEIGHBOUR FIX on a different plane: the task slot is cleared."""

    def edit(src):
        anchor = """  } catch (err: unknown) {
    res.status(400).json({ error: errorMessage(err) });
  }
});
"""
        assert src.count(anchor) == 1, 'M5 anchor not unique (%d)' % src.count(anchor)
        repl = """  } catch (err: unknown) {
    taskManager.clear();
    res.status(400).json({ error: errorMessage(err) });
  }
});
"""
        return src.replace(anchor, repl)

    _route_edit(edit)


def m6_fix_shaped_unused_validation(snap):
    """FIX-SHAPED BUT NOT A REPAIR: validate into a local and never use it."""

    def edit(src):
        anchor = """    const db = getDatabase();

    // 创建评测记录
"""
        assert src.count(anchor) == 1, 'M6 anchor not unique (%d)' % src.count(anchor)
        repl = """    const db = getDatabase();

    // R571 M6: computes a validation verdict and throws it away.
    const _allConfigsExist = config_ids.every(
      (cid: number) => !!(db.prepare('SELECT id FROM configs WHERE id = ?').get(cid) as any),
    );

    // 创建评测记录
"""
        return src.replace(anchor, repl)

    _route_edit(edit)


def m7_half_repair_links_only(snap):
    """HALF A REPAIR: transaction around the LINK LOOP only."""

    def edit(src):
        assert src.count(LINK_BLOCK) == 1, 'M7 link anchor not unique (%d)' % src.count(LINK_BLOCK)
        wrapped = "    db.transaction(() => {\n" + LINK_BLOCK + "    })();\n"
        return src.replace(LINK_BLOCK, wrapped)

    _route_edit(edit)


def m8_compensating_delete_in_catch(snap):
    """REAL REPAIR #3: compensate in the catch -- delete the row that was written.

    A third repair shape (neither a transaction nor pre-validation): the
    writes stay as they are, and the catch undoes what it can.
    """

    def edit(src):
        anchor = """  } catch (err: unknown) {
    res.status(400).json({ error: errorMessage(err) });
  }
});
"""
        assert src.count(anchor) == 1, 'M8 anchor not unique (%d)' % src.count(anchor)
        repl = """  } catch (err: unknown) {
    try {
      const _db2 = getDatabase();
      _db2.prepare('DELETE FROM evaluation_configs WHERE evaluation_id IN (SELECT id FROM evaluations WHERE status = ?)').run('PENDING');
      _db2.prepare('DELETE FROM evaluations WHERE status = ?').run('PENDING');
    } catch { /* best effort */ }
    taskManager.clear();
    res.status(400).json({ error: errorMessage(err) });
  }
});
"""
        return src.replace(anchor, repl)

    _route_edit(edit)


def m8_begin_without_rollback(snap):
    """ARTEFACT: BEGIN with no COMMIT and no ROLLBACK.

    This is NOT a repair candidate -- it is the shape a reader might MISTAKE
    for one.  Measured on the first run of this matrix: the connection is
    left inside an open transaction, so `resetDatabase()`'s own
    `db.transaction(...)` throws in the NEXT test's beforeEach and 10 arms
    go RED for a reason that has nothing to do with the orphan row.
    Recorded as ARTEFACT (never a kill) and asserted as such.
    """

    def edit(src):
        anchor = """  try {
    const evaluationId = taskManager.startTask(
"""
        assert src.count(anchor) == 1, 'M8 anchor not unique (%d)' % src.count(anchor)
        repl = """  try {
    getDatabase().exec('BEGIN');
    const evaluationId = taskManager.startTask(
"""
        out = src.replace(anchor, repl)
        return out

    _route_edit(edit)


# Expectation sets.  `kill` = arms that MUST flip RED; `survive` = arms that
# MUST stay GREEN; `flip` = arms expected to flip for a non-repair reason.
# The wrong-arm set is computed by SUBTRACTING the expectation from the
# OBSERVATION (never by scanning the expectation for matches).
MUTANTS = {
    'M1': ('REAL REPAIR -- both writes in one db.transaction',
           m1_real_repair_transaction,
           {'kill': ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'],
            'survive': ['K', 'L', 'M'], 'flip': []}),
    'M2': ('REAL REPAIR (different shape) -- ids validated before any write',
           m2_real_repair_prevalidate,
           # MEASURED (first run said the opposite): pre-validation adds no
           # `transaction` token, so the census arm I stays GREEN -- I is a
           # census about the transaction primitive, not about validation.
           # Arm M flips: the 400 is now a product 404, not SQLite's FK string.
           {'kill': ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'M'],
            'survive': ['I', 'K', 'L'], 'flip': []}),
    'M3': ('NEGATIVE CONTROL -- an inert comment in the route',
           m3_negative_control_comment,
           {'kill': [], 'survive': [], 'flip': []}),
    'M4': ('NEGATIVE CONTROL #2 -- an inert comment in a DIFFERENT file',
           m4_negative_control_comment_other_file,
           {'kill': [], 'survive': [], 'flip': []}),
    'M5': ('NEIGHBOUR FIX (different plane) -- the task slot is cleared',
           m5_neighbour_fix_clear_task_slot,
           # MEASURED: only arm E flips -- the neighbour plane.  It is a
           # scoped other-plane flip, not a kill of the orphan defect.
           {'kill': [], 'survive': [a for a in ARMS if a != 'E'], 'flip': ['E']}),
    'M6': ('FIX-SHAPED BUT NOT A REPAIR -- validation computed and discarded',
           m6_fix_shaped_unused_validation,
           {'kill': [], 'survive': list(ARMS), 'flip': []}),
    'M7': ('HALF A REPAIR -- transaction around the link loop only',
           m7_half_repair_links_only,
           # MEASURED: B and C pin the LINKS (they flip); A (the row itself)
           # stays GREEN -- the two halves of the defect are separable, and
           # this arm set is what says so.  I flips: the word `transaction`
           # is now in the route.
           {'kill': [], 'survive': ['A', 'D', 'E', 'F', 'G', 'H', 'K', 'L', 'M'],
            'flip': ['B', 'C', 'I']}),
    'M8': ('REAL REPAIR #3 (a third shape) -- compensating delete in the catch',
           m8_compensating_delete_in_catch,
           {'kill': ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J'],
            'survive': ['I', 'K', 'L', 'M'], 'flip': []}),
    'M9': ('ARTEFACT -- BEGIN with no COMMIT and no ROLLBACK',
           m8_begin_without_rollback,
           {'kill': [], 'survive': [], 'flip': [], 'artefact': True}),
}


def preflight():
    dirty = []
    for rel in OWNED:
        live = md5(os.path.join(REPO, rel))
        head = head_blob_md5(rel)
        if head is None:
            dirty.append('%s: no HEAD blob' % rel)
        elif live != head:
            dirty.append('%s: differs from HEAD' % rel)
    if dirty:
        print('PREFLIGHT REFUSED -- the tree is dirty:')
        for d in dirty:
            print('  ' + d)
        print('A matrix that measures a dirty tree reports a verdict about the dirt.')
        return False
    print('PREFLIGHT OK -- every owned file is byte-identical to HEAD.')
    return True


def main():
    if not preflight():
        return 2

    snap = Snapshot()
    for rel in OWNED:
        snap.take(rel)

    results = {}
    try:
        print('\n=== CONTROL: the defective tree (every arm must be GREEN) ===')
        arms, err = run_suite()
        if err:
            print('CONTROL HARNESS: %s' % err)
            return 3
        bad = [a for a, want in DEFECTIVE_CONTROL.items() if arms.get(a) != want]
        print('control: %d/%d GREEN%s' % (
            sum(1 for a in ARMS if arms.get(a) == 'GREEN'), len(ARMS),
            '' if not bad else '  UNEXPECTED: ' + ','.join(bad)))
        if bad:
            print('CONTROL FAILED -- the control state is not what the suite claims.')
            return 4
        control_arms = dict(arms)

        for name in sorted(MUTANTS):
            desc, fn, expect = MUTANTS[name]
            print('\n=== %s: %s ===' % (name, desc))
            snap.restore()
            fn(snap)
            changed = [rel for rel in OWNED if md5(os.path.join(REPO, rel)) != head_blob_md5(rel)]
            if not changed:
                print('%s: NOT-INJECTED (the file is byte-identical to HEAD)' % name)
                results[name] = {'verdict': 'NOT-INJECTED'}
                continue
            arms, err = run_suite()
            if err:
                print('%s: HARNESS -- %s' % (name, err))
                results[name] = {'verdict': 'HARNESS', 'error': err}
                continue
            flipped = sorted(a for a in ARMS if arms.get(a) != control_arms.get(a))
            red = sorted(a for a in ARMS if arms.get(a) == 'RED')
            print('%s: RED arms = %s' % (name, red if red else 'NONE'))
            if flipped:
                print('%s: flipped = %s' % (name, flipped))

            kill = expect['kill']
            survive = expect['survive']
            flip = expect.get('flip', [])

            # ARTEFACT bucket (R482-10 / R566): a mutation that moves the HARNESS
            # rather than the SUBJECT is not a verdict about the suite.  For M9 the
            # suite's own `resetDatabase()` runs inside an unclosed transaction, so
            # almost every arm goes RED for a reason unrelated to the orphan row.
            # It is recorded and never counted as a KILL (and never as a survivor).
            if expect.get('artefact'):
                verdict = 'ARTEFACT (not a behavioural verdict -- see note)'
                print('%s: VERDICT %s  red=%s' % (name, verdict, red))
                results[name] = {'verdict': verdict, 'flipped': flipped, 'red': red,
                                 'kill_expected': [] , 'survive_expected': [],
                                 'flip_expected': [], 'wrong_arms': [],
                                 'changed_files': changed}
                continue
            survive_broken = [a for a in survive if arms.get(a) != 'GREEN']
            kill_missing = [a for a in kill if arms.get(a) != 'RED']
            wrong_arms = sorted(set(flipped) - set(kill) - set(flip))
            expected_flip_missing = sorted(set(flip) - set(flipped))

            if survive_broken:
                if kill:
                    verdict = 'KILLED-PARTIAL (a must-stay-GREEN arm flipped: %s)' % ','.join(survive_broken)
                else:
                    verdict = 'SURVIVOR-BROKEN (a must-stay-GREEN arm flipped: %s)' % ','.join(survive_broken)
            elif wrong_arms:
                verdict = 'WRONG-ARM (an arm flipped that no expectation covers: %s)' % ','.join(wrong_arms)
            elif kill_missing:
                verdict = 'SURVIVED (scoped -- the expected kill arms %s stayed GREEN)' % ','.join(kill_missing)
            elif kill:
                verdict = 'KILLED'
            elif flip:
                if expected_flip_missing:
                    verdict = 'SCOPED-SURVIVOR (expected other-plane flips %s did NOT happen)' % ','.join(expected_flip_missing)
                else:
                    verdict = 'SCOPED-SURVIVOR (flipped only other-plane arms: %s)' % ','.join(flipped)
            else:
                verdict = 'NEG-CONTROL PASS' if not flipped else 'NEG-CONTROL FAIL'

            if verdict.startswith('SURVIVED') and flipped:
                verdict += ' [flipped only census/other-plane arms: %s]' % ','.join(flipped)

            print('%s: VERDICT %s' % (name, verdict))
            results[name] = {'verdict': verdict, 'flipped': flipped, 'red': red,
                              'kill_expected': kill, 'survive_expected': survive,
                              'flip_expected': flip, 'wrong_arms': wrong_arms,
                              'changed_files': changed}
    finally:
        snap.restore()
        for rel in OWNED:
            live = md5(os.path.join(REPO, rel))
            head = head_blob_md5(rel)
            print('RESTORE %s: %s' % (rel, 'OK (byte-identical to HEAD)' if live == head else 'MISMATCH'))

    out = os.path.join(REPO, '_tmp', 'r571_matrix_result.json')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, 'w') as f:
        json.dump(results, f, indent=2)
    print('\nMatrix result written to %s' % out)

    counts = {'KILLED': 0, 'SCOPED-SURVIVOR': 0, 'NEG-CONTROL PASS': 0,
              'ARTEFACT': 0, 'FAILED': 0, 'HARNESS': 0, 'NOT-INJECTED': 0}
    failures = []
    for name, res in sorted(results.items()):
        v = res['verdict']
        if v.startswith('HARNESS'):
            counts['HARNESS'] += 1
        elif v.startswith('NOT-INJECTED'):
            counts['NOT-INJECTED'] += 1
        elif v.startswith('ARTEFACT'):
            counts['ARTEFACT'] += 1
        elif v == 'KILLED':
            counts['KILLED'] += 1
        elif v.startswith('SCOPED-SURVIVOR'):
            counts['SCOPED-SURVIVOR'] += 1
        elif v == 'NEG-CONTROL PASS':
            counts['NEG-CONTROL PASS'] += 1
        else:
            counts['FAILED'] += 1
            failures.append('%s: %s' % (name, v))

    print('\n=== MATRIX VERDICT ===')
    print('KILLED=%d SCOPED-SURVIVOR=%d NEG-CONTROL PASS=%d ARTEFACT=%d FAILED=%d HARNESS=%d NOT-INJECTED=%d'
          % (counts['KILLED'], counts['SCOPED-SURVIVOR'],
             counts['NEG-CONTROL PASS'], counts['ARTEFACT'], counts['FAILED'],
             counts['HARNESS'], counts['NOT-INJECTED']))
    for f in failures:
        print('  FAILURE %s' % f)
    return 0 if not failures else 1


if __name__ == '__main__':
    raise SystemExit(main())
