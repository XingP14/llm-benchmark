#!/usr/bin/env python3
"""
R553 mutation matrix -- the LABEL plane.

CONTROL STATE ON THE DEFECTIVE TREE (must be asserted, not inferred):
    A, A2, A3, B, B2, B3, B4, C, C2, D, D2, D3, E, E2, E3, F, F2, F3  ALL GREEN.

House style (shared with R535 / R537 / R539 / R546 / R548 / R551): every arm
PINS the observed defective behaviour, so the suite is GREEN on the defective
tree and a REPAIR flips the corresponding arm RED.  That is the kill signal.
(This repo's CI runs the WHOLE jest suite, so a suite that is RED on the
defective tree would turn the release gate RED -- a CI gate and a defect
detector are different instruments.)

The matrix's question for every mutant is exactly one:
    "did the set of RED arms CHANGE?"

ARMS (mutants):
    M1  THE REAL REPAIR #1 -- the fetchers RECORD the label they were given
        on the returned QuestionScore (subset / mode / riskCategories).
        Expected: B2 flips RED (the scores now carry the label) and B3 flips
        RED (a writer now exists in src/) and B4 flips RED (the sub-label
        helper now finds a score).  B stays GREEN -- the repair does not
        change what goes ONTO THE WIRE, only what comes back.
        => KILLED.
    M2  THE REAL REPAIR #2 -- the result-level label is AGGREGATED upward
        from the scores onto the EvaluationResult, exactly as the type
        JSDoc claims.  Expected: A flips RED (the result now carries a
        label) and A3 flips RED (the helper stops returning null).  A2
        flips RED too (an assignment now exists in src/).
        => KILLED.
    M3  THE REAL REPAIR #3 -- the result-level label is set by the DISPATCH
        helper (the other plausible repair shape: aggregate in
        dispatchV050External rather than in the fetcher).  Expected: A flips
        RED, A2 flips RED, A3 flips RED.  This is a DIFFERENT repair shape
        from M2, and both must be killed -- killing only one proves the
        suite measures a mechanism rather than the defect.
        => KILLED.
    M4  A NEGATIVE CONTROL -- an inert comment.  Expected: the control state
        is UNCHANGED (all 18 GREEN).  => NEG-CONTROL PASS.
    M5  A SECOND NEGATIVE CONTROL, in a DIFFERENT file (a comment in the
        reporter).  It must also leave the control state UNCHANGED, which
        proves the matrix does not report RED for anything it touches.
        => NEG-CONTROL PASS.
    M6  A NEIGHBOUR FIX that is NOT this suite's subject: the CSV report
        gains a `sample_size` column (a different plane -- the published
        artifact's shape).  Expected: NO arm flips; the suite pins the
        LABEL plane, not the report shape.  It must SURVIVE, and the driver
        records why (R512-6: a scoped survivor is recorded, not smoothed).
    M7  A FIX-SHAPED MUTANT THAT DOES NOT REPAIR: the fetcher computes the
        label into a LOCAL variable and never puts it on the returned
        object.  This is the "looks like the repair, changes nothing" shape
        (R461 / R463 family).  Expected: NO arm flips -- the defect is
        still there, because the value still never lands on the score.
        It must SURVIVE, and its survival is the point: it proves the
        suite pins the OBSERVABLE (the label on the returned score), not
        the presence of a computation.

NOT-INJECTED / HARNESS buckets are separate and are reported, never
silently folded into a verdict (R507 / R489 / R530 discipline).  A mutant
that does not COMPILE is a HARNESS, never a kill.

The driver snapshots the bytes AND the mtime of every file it touches, and
restores both on EVERY exit path, because a byte-restore that bumps the
mtime turns a mtime-based staleness guard RED (R535 / R546 / R548 / #208
driver note).

It also PRE-FLIGHTS the tree: if an owned file already differs from HEAD
before the matrix starts, the matrix refuses to run and says so.  A matrix
that measures a dirty tree reports a verdict about the dirt.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys


def _resolve_tool(name):
    """Resolve a tool from the TREE this script stands in (never `npx`).

    R514/R517/R548: `npx` DOWNLOADS a tool, so a driver can measure with a
    DIFFERENT MAJOR of its runner than the repository pins.
    """
    import importlib.util

    here = os.path.dirname(os.path.abspath(__file__))
    resolver = os.path.join(here, 'resolve_tool.py')
    if not os.path.exists(resolver):
        raise SystemExit(
            '%s does not exist -- this driver resolves its toolchain from the '
            'tree it stands in, and the resolver must sit beside it.' % resolver
        )
    spec = importlib.util.spec_from_file_location('_resolve_tool_mod', resolver)
    if spec is None or spec.loader is None:
        raise SystemExit('cannot load the resolver at %s' % resolver)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.resolve_tool(name)


REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
SUITE = 'tests/r553-label-plane.test.ts'
EVALUATOR = 'src/core/evaluator.ts'
REPORTER = 'src/core/reporter.ts'

OWNED = [EVALUATOR, REPORTER]

ARMS = {
    'A': 'the real EvaluationResult carries NO dispatchType',
    'A2': 'NO live code assigns to a result-level dispatchType',
    'A3': "the reporter's result-level label helper returns null on a REAL evaluation",
    'B': "the operator's subset / mode / risk_categories DO reach the outbound body",
    'B2': 'NONE of the returned QuestionScores record the label that was sent',
    'B3': 'NO live code writes subset / mode / riskCategories onto a QuestionScore',
    'B4': 'the sub-label helper finds nothing on a REAL evaluation',
    'C': 'the published Markdown / HTML / CSV carry NO label at all',
    'C2': 'two evaluations with DIFFERENT labels publish IDENTICAL artifacts',
    'D': 'the shipped type-layer test proves PRESENCE, never a writer',
    'D2': 'the shipped sub-label test proves PRESENCE, never a writer',
    'D3': 'the shipped reporter test proves the RESULT-level label renders -- never that it is set',
    'E': 'config.example.json (shipped in the npm package) publishes the labels',
    'E2': 'the declared type surface documents the value as INJECTED BY THE FETCHER',
    'E3': 'the result-level aggregation the JSDoc describes has no implementation',
    'F': 'a hand-built result WITH a label renders the subtitle (so the readers work)',
    'F2': 'a hand-built score WITH subset/mode/risk renders the sub-label',
    'F3': 'the readers and the writers are on DIFFERENT LAYERS -- the positive control proves the gap',
}
# On the DEFECTIVE tree: EVERY arm is GREEN (house style).
DEFECTIVE_CONTROL = {a: 'GREEN' for a in ARMS}


def md5(path):
    with open(path, 'rb') as f:
        return hashlib.md5(f.read()).hexdigest()


def stat_sig(path):
    st = os.stat(path)
    return (st.st_mtime_ns, st.st_mode)


def head_blob_md5(rel):
    """The md5 of the file as it is at HEAD (so a dirty tree is detectable)."""
    proc = subprocess.run(['git', 'show', 'HEAD:' + rel], cwd=REPO,
                          capture_output=True)
    if proc.returncode != 0:
        return None
    return hashlib.md5(proc.stdout).hexdigest()


class Snapshot:
    """Repo-owned snapshot. NEVER /tmp (it gets pruned -- R507)."""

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

    def cleanup(self):
        pass


def run_suite():
    """Run the R553 suite and return (arms, error)."""
    jest = _resolve_tool('jest')
    out_path = os.path.join(REPO, '_tmp', 'r553_matrix_result.json')
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    if os.path.exists(out_path):
        os.remove(out_path)
    cmd = [jest, SUITE, '--no-coverage', '--runInBand', '--forceExit',
           '--json', '--outputFile', out_path]
    try:
        proc = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True,
                              timeout=900)
    except subprocess.TimeoutExpired:
        return None, 'JEST_TIMEOUT'
    if not os.path.exists(out_path):
        return None, 'JEST_NO_OUTPUT: ' + (proc.stdout[-1500:] or '') + \
            (proc.stderr[-1500:] or '')
    data = json.load(open(out_path))
    os.remove(out_path)

    suite_result = None
    for tr in data.get('testResults', []):
        if tr.get('name', '').endswith(SUITE):
            suite_result = tr
            break
    if suite_result is None:
        return None, 'SUITE_NOT_FOUND'

    # A suite that did not compile produces zero assertions.  That is a
    # HARNESS, never a verdict about the subject (R489 / R530 discipline).
    if suite_result.get('status') == 'failed' and \
            not suite_result.get('assertionResults'):
        return None, 'SUITE_DID_NOT_COMPILE: ' + \
            (suite_result.get('message') or '')[:600]

    arms = {}
    for assertion in suite_result.get('assertionResults', []):
        title = assertion.get('title', '')
        m = re.search(r'arm ([A-Z][A-Z]?[0-9]?):', title)
        if not m:
            continue
        key = m.group(1)
        status = assertion.get('status')
        if status == 'passed':
            arms[key] = 'GREEN'
        elif status == 'failed':
            arms[key] = 'RED'
        else:
            arms[key] = 'ABSENT'

    missing = [a for a in ARMS if a not in arms]
    if missing:
        return arms, 'ARMS_MISSING:' + ','.join(missing)

    if data.get('numFailedTests', 0) and data.get('numPassedTests', 0) == 0:
        return arms, 'ZERO_TESTS_RUN'
    return arms, None


# --------------------------------------------------------------- mutations

def m1_real_repair_fetcher_records_label(snap):
    """THE REAL REPAIR #1: the fetchers RECORD the label they were given.

    Each fetcher already RECEIVES the label as a parameter (subset / mode /
    riskCategories).  The repair puts it on the returned QuestionScore.
    """
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()

    # terminal_bench -- carries `subset`.
    needle = """      return {
        questionId,
        category: 'terminal_bench',
        score: Math.round(normalized * 10) / 10,
        dimension: 'coding',
        modelOutput: JSON.stringify(data).slice(0, 500),
        detail,
        dispatchType,
      };"""
    repl = """      return {
        questionId,
        category: 'terminal_bench',
        score: Math.round(normalized * 10) / 10,
        dimension: 'coding',
        modelOutput: JSON.stringify(data).slice(0, 500),
        detail,
        dispatchType,
        subset,
      };"""
    assert src.count(needle) == 1, 'M1 terminal_bench anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)

    # process_aware_scoring -- carries `subset` AND `mode`.
    needle = """      return {
        questionId,
        category: 'process_aware_scoring',
        score: Math.round(normalized * 10) / 10,
        dimension: 'coding',
        modelOutput: JSON.stringify(data).slice(0, 500),
        detail,
        dispatchType,
      };"""
    repl = """      return {
        questionId,
        category: 'process_aware_scoring',
        score: Math.round(normalized * 10) / 10,
        dimension: 'coding',
        modelOutput: JSON.stringify(data).slice(0, 500),
        detail,
        dispatchType,
        subset,
        mode,
      };"""
    assert src.count(needle) == 1, 'M1 process_aware anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)

    open(p, 'w').write(src)


def m2_real_repair_aggregate_onto_result(snap):
    """THE REAL REPAIR #2: aggregate the label UPWARD onto the result.

    This is the shape the type JSDoc describes ("通过 QuestionScore.dispatchType
    反向汇总至此").  The aggregation happens after the models are evaluated.
    """
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()
    needle = """    return results;
  }"""
    repl = """    for (const _r of results) {
      const _t = _r.scores.find((s) => typeof s.dispatchType === 'string' && s.dispatchType.length > 0);
      if (_t) (_r as { dispatchType?: string }).dispatchType = _t.dispatchType;
    }

    return results;
  }"""
    assert src.count(needle) == 1, 'M2 anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


def m3_real_repair_aggregate_in_dispatch_helper(snap):
    """THE REAL REPAIR #3: aggregate in the DISPATCH helper instead.

    A DIFFERENT repair shape from M2: the dispatch helper sets the label on
    the result as it pushes the score.  Both must be killed -- killing only
    one proves the suite measures a mechanism rather than the defect.
    """
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()
    needle = """        const score = await fetcher(apiBase, result.model, timeoutMs, cfg?.type ?? defaultDispatchType(benchmarkName));
        result.scores.push(score);"""
    repl = """        const score = await fetcher(apiBase, result.model, timeoutMs, cfg?.type ?? defaultDispatchType(benchmarkName));
        result.scores.push(score);
        if (typeof score.dispatchType === 'string' && score.dispatchType.length > 0) {
          (result as { dispatchType?: string }).dispatchType = score.dispatchType;
        }"""
    assert src.count(needle) == 1, 'M3 anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


def m4_negative_control_comment(snap):
    """A NEGATIVE CONTROL -- an inert comment in the evaluator."""
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()
    needle = "  /**\n   * v0.5.0 dispatch: cyberseceval3 真实 fetch"
    repl = ("  // R553 negative control: an inert comment. Nothing below changes.\n"
            "  /**\n   * v0.5.0 dispatch: cyberseceval3 真实 fetch")
    assert src.count(needle) == 1, 'M4 anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


def m5_negative_control_comment_other_file(snap):
    """A SECOND NEGATIVE CONTROL, in a DIFFERENT file."""
    p = os.path.join(REPO, REPORTER)
    src = open(p).read()
    needle = "export function getDispatchTypeCell(result: EvaluationResult | undefined): string | null {"
    repl = ("// R553 negative control #2: an inert comment in a DIFFERENT file.\n"
            "export function getDispatchTypeCell(result: EvaluationResult | undefined): string | null {")
    assert src.count(needle) == 1, 'M5 anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


def m6_neighbour_fix_csv_column(snap):
    """A NEIGHBOUR FIX on a DIFFERENT plane: the CSV gains a `sample_size` column.

    Must SURVIVE -- the suite pins the LABEL plane, not the report shape.
    """
    p = os.path.join(REPO, REPORTER)
    src = open(p).read()
    needle = "    const headers = ['rank', 'model', 'total', ...dimKeys, ...ciHeaders, 'duration_s', 'questions'];"
    repl = ("    const headers = ['rank', 'model', 'total', ...dimKeys, ...ciHeaders, "
            "'duration_s', 'questions', 'sample_size'];")
    assert src.count(needle) == 1, 'M6 anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)

    needle2 = """        (r.duration / 1000).toFixed(2),
        r.scores.length,
      ];"""
    repl2 = """        (r.duration / 1000).toFixed(2),
        r.scores.length,
        r.scores.length,
      ];"""
    assert src.count(needle2) == 1, 'M6b anchor not unique (%d)' % src.count(needle2)
    src = src.replace(needle2, repl2)
    open(p, 'w').write(src)


def m7_fix_shaped_but_not_a_repair(snap):
    """A FIX-SHAPED mutant that does NOT repair.

    The fetcher COMPUTES the label into a local variable and never puts it
    on the returned object.  It looks like the repair and changes nothing.
    It MUST SURVIVE -- and its survival is the point: it proves the suite
    pins the OBSERVABLE (the label ON the returned score), not the presence
    of a computation (R461 / R463 family).
    """
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()
    needle = """      return {
        questionId,
        category: 'terminal_bench',
        score: Math.round(normalized * 10) / 10,
        dimension: 'coding',
        modelOutput: JSON.stringify(data).slice(0, 500),
        detail,
        dispatchType,
      };"""
    repl = """      const _recordedSubset = subset;
      void _recordedSubset;
      return {
        questionId,
        category: 'terminal_bench',
        score: Math.round(normalized * 10) / 10,
        dimension: 'coding',
        modelOutput: JSON.stringify(data).slice(0, 500),
        detail,
        dispatchType,
      };"""
    assert src.count(needle) == 1, 'M7 anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


MUTANTS = {
    'M1': ('REAL REPAIR -- the fetchers record subset/mode/riskCategories on the returned score',
           m1_real_repair_fetcher_records_label,
           {'B2': 'RED', 'B3': 'RED', 'B4': 'RED'}),
    'M2': ('REAL REPAIR -- the result-level label is aggregated upward from the scores',
           m2_real_repair_aggregate_onto_result,
           {'A': 'RED', 'A2': 'RED', 'A3': 'RED'}),
    'M3': ('REAL REPAIR (different shape) -- the label is aggregated in the dispatch helper',
           m3_real_repair_aggregate_in_dispatch_helper,
           {'A': 'RED', 'A2': 'RED', 'A3': 'RED'}),
    'M4': ('NEGATIVE CONTROL -- an inert comment in the evaluator',
           m4_negative_control_comment,
           None),
    'M5': ('NEGATIVE CONTROL #2 -- an inert comment in a DIFFERENT file',
           m5_negative_control_comment_other_file,
           None),
    'M6': ('NEIGHBOUR FIX (different plane) -- the CSV gains a sample_size column',
           m6_neighbour_fix_csv_column,
           None),
    'M7': ('FIX-SHAPED BUT NOT A REPAIR -- the label is computed and dropped',
           m7_fix_shaped_but_not_a_repair,
           None),
}


def preflight():
    """Refuse to run against a dirty tree (a matrix measures the tree)."""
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
            # Verify the mutation actually changed the file (R507: a stale
            # needle means the mutant was NEVER APPLIED).
            changed = [rel for rel in OWNED
                       if md5(os.path.join(REPO, rel)) != head_blob_md5(rel)]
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
            if expect is None:
                verdict = 'NEG-CONTROL PASS' if not flipped else 'NEG-CONTROL FAIL'
            else:
                if not flipped:
                    verdict = 'SURVIVED (scoped)'
                else:
                    ok = all(arms.get(a) == w for a, w in expect.items())
                    verdict = 'KILLED' if ok else 'KILLED-PARTIAL (wrong arms flipped)'
            print('%s: VERDICT %s' % (name, verdict))
            results[name] = {'verdict': verdict, 'flipped': flipped, 'red': red,
                              'changed_files': changed}
    finally:
        snap.restore()
        for rel in OWNED:
            live = md5(os.path.join(REPO, rel))
            head = head_blob_md5(rel)
            print('RESTORE %s: %s' % (rel, 'OK (byte-identical to HEAD)' if live == head else 'MISMATCH'))

    out = os.path.join(REPO, '_tmp', 'r553_matrix_result.json')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, 'w') as f:
        json.dump(results, f, indent=2)
    print('\nMatrix result written to %s' % out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
