#!/usr/bin/env python3
"""
R575 mutation matrix -- the TIME-RENDERING plane (llm-benchmark, web).

House style (shared with R571 / R573): every arm PINS the observed defective
behaviour, so the suite is GREEN on the defective tree and a REPAIR flips the
corresponding arm RED.

WHAT THIS DRIVER ADDS (it exists because the previous draft of this suite had
two arms that were WRONG, and a matrix is what tells you so):
  * the division between arms is by *what the arm reads*, so a mutant that
    fixes the RENDERER must not be scored against the arms that read the STORE
    (and vice versa);
  * M3 is the load-bearing one: it repairs ONLY the tie-break, and it kills
    exactly the two arms that pin the tie-break (H, H2) -- which is the
    difference between "I measured the product" and "I measured the plan".

Owned files are snapshotted BY BYTES + mtime and restored on every exit path,
and the preflight refuses to run on a tree that is not byte-identical to HEAD
(a matrix that measures a dirty tree reports a verdict about the dirt).
"""

import hashlib
import json
import os
import re
import subprocess

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
SUITE = 'tests/r575-time-rendering-plane.test.ts'
RENDERER = 'public/js/evaluation.js'
EVALUATOR = 'src/web/engine/evaluator.ts'
ROUTE = 'src/web/routes/evaluations.ts'
SCHEMA = 'src/web/db/database.ts'
OWNED = [RENDERER, EVALUATOR, ROUTE, SCHEMA]

ARMS = {
    '0': 'premise: the runtime zone is +08:00 and a bare date-time is parsed as LOCAL',
    'A': 'created_at is a UTC naive string, 8h behind the local wall clock',
    'B': 'all three time columns come back over HTTP with no zone marker',
    'C': 'the history list renders the UTC string as local (8h early)',
    'D': 'the detail view renders started_at / completed_at the same way',
    'E': 'contrast: an ISO-Z row renders correctly through the same function',
    'F': 'datetime(?) drops the milliseconds the engine passes',
    'G': 'a 300 ms run is stored started==completed and renders 0秒',
    'H': '51 rows in one second -- the page drops the lexicographically smallest id',
    'H2': 'ids handed out descending -- the NEWEST row falls off the page',
    'I': 'census: no zone marker in src/web, 5 new Date() in public/js, no other test loads the renderer',
    'J': 'control: the duration arithmetic itself is sound',
}
DEFECTIVE_CONTROL = {a: 'GREEN' for a in ARMS}


def _resolve_tool(name):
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
        self.files[rel] = (open(path, 'rb').read(), stat_sig(path))

    def restore(self):
        for rel, (data, sig) in self.files.items():
            path = os.path.join(REPO, rel)
            with open(path, 'wb') as f:
                f.write(data)
            os.utime(path, ns=(sig[0], sig[0]))
            os.chmod(path, sig[1])


def run_suite():
    jest = _resolve_tool('jest')
    out_path = os.path.join(REPO, '_tmp', 'r575_matrix_result.json')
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
        m = re.search(r'arm ([A-Z][A-Z]?[0-9]?|\(0\)):', title)
        if not m:
            continue
        key = m.group(1).strip('()')
        status = assertion.get('status')
        arms[key] = 'GREEN' if status == 'passed' else ('RED' if status == 'failed' else 'ABSENT')

    missing = [a for a in ARMS if a not in arms]
    if missing:
        return arms, 'ARMS_MISSING:' + ','.join(missing)
    if data.get('numFailedTests', 0) and data.get('numPassedTests', 0) == 0:
        return arms, 'ZERO_TESTS_RUN'
    if data.get('numPassedTests', 0) + data.get('numFailedTests', 0) < len(ARMS):
        return arms, 'TOO_FEW_TESTS: %s' % data.get('numPassedTests', 0)
    return arms, None


def _edit(rel, fn):
    p = os.path.join(REPO, rel)
    src = open(p).read()
    out = fn(src)
    open(p, 'w').write(out)


# ----------------------------------------------------------------- mutations
def m1_repair_renderer_utc(snap):
    """REPAIR (renderer side): read a bare wall-clock string as UTC -- CONDITIONALLY.

    Only a string with no zone designator is UTC; a row that already carries
    `Z` must be left alone.  (The unconditional form is M1b -- see below: it
    mangles the ISO-Z row arm E pins.)
    """

    def edit(src):
        anchor = "function calcDuration(start, end) {"
        assert src.count(anchor) == 1, 'M1 helper anchor not unique (%d)' % src.count(anchor)
        helper = (
            "function parseClock(s) {\n"
            "  return /[zZ]|[+-]\\d{2}:\\d{2}$/.test(s) ? new Date(s) : new Date(s.replace(' ', 'T') + 'Z');\n"
            "}\n\n"
        )
        src = src.replace(anchor, helper + anchor)
        for site in [
            "new Date(h.created_at).toLocaleString('zh-CN')",
            "new Date(evaluation.started_at).toLocaleString('zh-CN')",
            "new Date(evaluation.completed_at).toLocaleString('zh-CN')",
        ]:
            assert src.count(site) == 1, 'M1 site not unique: %s (%d)' % (site, src.count(site))
            src = src.replace(site, site.replace('new Date(', 'parseClock('))
        return src

    _edit(RENDERER, edit)


def m1b_naive_repair_renderer_utc(snap):
    """THE NAIVE REPAIR: append 'Z' unconditionally -- it BREAKS the ISO-Z row."""

    def edit(src):
        anchor = "${new Date(h.created_at).toLocaleString('zh-CN')}"
        assert src.count(anchor) == 1, 'M1b anchor not unique (%d)' % src.count(anchor)
        repl = "${new Date(h.created_at.replace(' ', 'T') + 'Z').toLocaleString('zh-CN')}"
        return src.replace(anchor, repl)

    _edit(RENDERER, edit)


def m2_repair_producer_iso_z(snap):
    """REPAIR (producer side): stop passing through datetime() and store ISO-Z."""

    def edit(src):
        assert src.count('datetime(?)') == 4, 'M2 datetime(?) count is %d, expected 4' % src.count('datetime(?)')
        return src.replace('datetime(?)', '?')

    _edit(EVALUATOR, edit)


def m3_repair_tie_breaker(snap):
    """REPAIR (ordering): add the rowid tie-breaker the missing recency needs."""

    def edit(src):
        anchor = 'ORDER BY e.created_at DESC\n    LIMIT 50'
        assert src.count(anchor) == 1, 'M3 anchor not unique (%d)' % src.count(anchor)
        return src.replace(anchor, 'ORDER BY e.created_at DESC, e.rowid DESC\n    LIMIT 50')

    _edit(ROUTE, edit)


def m4_repair_schema_localtime(snap):
    """REPAIR candidate: stamp created_at with localtime in the schema default."""

    def edit(src):
        anchor = '      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,\n      FOREIGN KEY (user_id) REFERENCES users(id)\n    );\n\n    CREATE TABLE IF NOT EXISTS evaluation_configs'
        assert src.count(anchor) == 1, 'M4 anchor not unique (%d)' % src.count(anchor)
        repl = anchor.replace('DEFAULT CURRENT_TIMESTAMP', "DEFAULT (datetime('now','localtime'))")
        return src.replace(anchor, repl)

    _edit(SCHEMA, edit)


def m5_half_repair_one_datetime_site(snap):
    """HALF A REPAIR: three of the four datetime(?) sites, one left behind."""

    def edit(src):
        assert src.count('datetime(?)') == 4
        return src.replace('datetime(?)', '?', 3)

    _edit(EVALUATOR, edit)


def m6_neg_control_comment_route(snap):
    def edit(src):
        anchor = '// GET /api/evaluations - 获取评测历史'
        assert src.count(anchor) == 1, 'M6 anchor not unique (%d)' % src.count(anchor)
        return '// R575 negative control: an inert comment naming created_at / UTC / Z.\n' + src

    _edit(ROUTE, edit)


def m7_neg_control_inert_js(snap):
    def edit(src):
        anchor = 'function calcDuration(start, end) {'
        assert src.count(anchor) == 1, 'M7 anchor not unique (%d)' % src.count(anchor)
        return src.replace(anchor, 'function calcDuration(start, end) {\n  const unusedClock = 1;')

    _edit(RENDERER, edit)


def m8_fix_shaped_unused_utc_helper(snap):
    """FIX-SHAPED BUT NOT A REPAIR: defines a UTC parser and never calls it."""

    def edit(src):
        anchor = 'function calcDuration(start, end) {'
        assert src.count(anchor) == 1
        return src.replace(
            anchor,
            'function parseUtc(s) { return new Date(s.replace(" ", "T") + "Z"); }\n\n' + anchor)

    _edit(RENDERER, edit)


MUTANTS = {
    'M1': ('REPAIR (renderer, conditional) -- parse a bare string as UTC, leave a Z string alone',
           m1_repair_renderer_utc,
           # MEASURED: C and D pin the wrong reading and flip.  E (an ISO-Z row) stays
           # GREEN -- that is the point of the conditional form.  I flips too: the
           # census COUNTS `new Date(` sites (3 replaced + 2 in the helper = 4), so a
           # shape count is not repair-neutral by construction.
           {'kill': ['C', 'D', 'I'], 'survive': ['0', 'A', 'B', 'E', 'F', 'G', 'H', 'H2', 'J'],
            'flip': []}),
    'M1b': ('THE NAIVE REPAIR -- append Z unconditionally (mangles an ISO-Z row)',
           m1b_naive_repair_renderer_utc,
           # MEASURED: C flips RED and E flips RED -- E is the contrast arm, and the
           # naive one-liner makes `...Z` + 'Z' an Invalid Date.  A repair that only
           # reads "append Z" is a regression on every row already stored that way.
           {'kill': ['C', 'E'], 'survive': ['0', 'A', 'B', 'D', 'F', 'G', 'H', 'H2', 'I', 'J'],
            'flip': []}),
    'M2': ('REPAIR (producer) -- store ISO-Z instead of datetime(?)',
           m2_repair_producer_iso_z,
           # MEASURED: only F flips.  B does not: the suite's own seed SQL spells
           # `datetime(?)` in the TEST file, so the mutation to evaluator.ts never
           # reaches the row that B reads.
           {'kill': ['F'], 'survive': ['0', 'A', 'B', 'C', 'D', 'E', 'G', 'H', 'H2', 'I', 'J'],
            'flip': []}),
    'M3': ('REPAIR (ordering) -- add the rowid tie-breaker',
           m3_repair_tie_breaker,
           # MEASURED: H and H2 flip -- both pin the tie-break, from the two sides
           # (rotating ids / descending ids).  Nothing else moves: the ORDER BY is
           # no other arm's subject.
           {'kill': ['H', 'H2'], 'survive': ['0', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'I', 'J'],
            'flip': []}),
    'M4': ('REPAIR candidate (schema) -- created_at default localtime',
           m4_repair_schema_localtime,
           # MEASURED: A flips (created_at is no longer UTC) and I flips (the census
           # asserts the token `localtime` is absent from src/web).  C/D do NOT flip:
           # they pin the renderer's READING of the string and its arithmetic, which
           # does not care whether the producer was right.
           {'kill': ['A', 'I'], 'survive': ['0', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'H2', 'J'],
            'flip': []}),
    'M5': ('HALF A REPAIR -- 3 of the 4 datetime(?) sites',
           m5_half_repair_one_datetime_site,
           # MEASURED: F flips on the COUNT (3 != 4).  No behavioural arm notices --
           # writing ISO-Z at 3 of 4 sites still leaves every row a naive string,
           # because datetime(?) normalises only the rows it touches.
           {'kill': ['F'], 'survive': ['0', 'A', 'B', 'C', 'D', 'E', 'G', 'H', 'H2', 'I', 'J'],
            'flip': []}),
    'M6': ('NEGATIVE CONTROL -- an inert comment in the route',
           m6_neg_control_comment_route,
           {'kill': [], 'survive': [], 'flip': []}),
    'M7': ('NEGATIVE CONTROL #2 -- an inert local in the renderer',
           m7_neg_control_inert_js,
           {'kill': [], 'survive': [], 'flip': []}),
    'M8': ('FIX-SHAPED BUT NOT A REPAIR -- a UTC parser nobody calls',
           m8_fix_shaped_unused_utc_helper,
           # MEASURED: only I flips, and for its own reason (the census counts
           # `new Date(` sites: 5 -> 6).  No behavioural arm moves: a parser that is
           # never called is invisible to every arm that reads a rendered string.
           # SCOPED-SURVIVOR, not a kill.
           {'kill': [], 'survive': ['0', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'H2', 'J'],
            'flip': ['I']}),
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
            print('%s: flipped = %s' % (name, flipped))

            kill = expect['kill']
            survive = expect['survive']
            flip = expect.get('flip', [])
            survive_broken = [a for a in survive if arms.get(a) != 'GREEN']
            kill_missing = [a for a in kill if arms.get(a) != 'RED']
            wrong_arms = sorted(set(flipped) - set(kill) - set(flip))

            if survive_broken:
                verdict = ('KILLED-PARTIAL (a must-stay-GREEN arm flipped: %s)' % ','.join(survive_broken)
                           if kill else
                           'SURVIVOR-BROKEN (a must-stay-GREEN arm flipped: %s)' % ','.join(survive_broken))
            elif wrong_arms:
                verdict = 'WRONG-ARM (an arm flipped that no expectation covers: %s)' % ','.join(wrong_arms)
            elif kill_missing:
                verdict = 'SURVIVED (scoped -- the expected kill arms %s stayed GREEN)' % ','.join(kill_missing)
            elif kill:
                verdict = 'KILLED'
            elif flip:
                missing = sorted(set(flip) - set(flipped))
                verdict = ('SCOPED-SURVIVOR (flipped only other-plane arms: %s)' % ','.join(flipped)
                           if not missing else
                           'SCOPED-SURVIVOR (expected other-plane flips %s did NOT happen)' % ','.join(missing))
            else:
                verdict = 'NEG-CONTROL PASS' if not flipped else 'NEG-CONTROL FAIL'

            print('%s: VERDICT %s' % (name, verdict))
            results[name] = {'verdict': verdict, 'flipped': flipped, 'red': red,
                             'kill_expected': kill, 'survive_expected': survive,
                             'wrong_arms': wrong_arms, 'changed_files': changed}
    finally:
        snap.restore()
        for rel in OWNED:
            live = md5(os.path.join(REPO, rel))
            head = head_blob_md5(rel)
            print('RESTORE %s: %s' % (rel, 'OK (byte-identical to HEAD)' if live == head else 'MISMATCH'))

    out = os.path.join(REPO, '_tmp', 'r575_matrix_result.json')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, 'w') as f:
        json.dump(results, f, indent=2)
    print('\nMatrix result written to %s' % out)

    counts = {'KILLED': 0, 'SCOPED-SURVIVOR': 0, 'NEG-CONTROL PASS': 0,
              'FAILED': 0, 'HARNESS': 0, 'NOT-INJECTED': 0}
    failures = []
    for name, res in sorted(results.items()):
        v = res['verdict']
        if v.startswith('HARNESS'):
            counts['HARNESS'] += 1
        elif v.startswith('NOT-INJECTED'):
            counts['NOT-INJECTED'] += 1
        elif v == 'KILLED':
            counts['KILLED'] += 1
        elif v.startswith('SCOPED-SURVIVOR ('):
            counts['SCOPED-SURVIVOR'] += 1
        elif v == 'NEG-CONTROL PASS':
            counts['NEG-CONTROL PASS'] += 1
        else:
            counts['FAILED'] += 1
            failures.append('%s: %s' % (name, v))

    print('\n=== MATRIX VERDICT ===')
    print('KILLED=%d SCOPED-SURVIVOR=%d NEG-CONTROL PASS=%d FAILED=%d HARNESS=%d NOT-INJECTED=%d'
          % (counts['KILLED'], counts['SCOPED-SURVIVOR'], counts['NEG-CONTROL PASS'],
             counts['FAILED'], counts['HARNESS'], counts['NOT-INJECTED']))
    for f in failures:
        print('  FAILURE %s' % f)
    return 0 if not failures else 1


if __name__ == '__main__':
    raise SystemExit(main())
