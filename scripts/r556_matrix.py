#!/usr/bin/env python3
"""
R556 mutation matrix -- the ANNOUNCEMENT plane.

CONTROL STATE ON THE DEFECTIVE TREE (must be asserted, not inferred):
    A, A2, B, B2, B3, B4, C, C2, D, D2, E, E2, F  ALL GREEN.

House style (shared with R535 / R537 / R539 / R546 / R548 / R551 / R553):
every arm PINS the observed defective behaviour, so the suite is GREEN on
the defective tree and a REPAIR flips the corresponding arm RED.  That is
the kill signal.  (This repo's CI runs the WHOLE jest suite, so a suite
that is RED on the defective tree would turn the release gate RED -- a CI
gate and a defect detector are different instruments.)

The matrix's question for every mutant is exactly one:
    "did the set of RED arms CHANGE?"

ARMS (mutants):
    M1  THE REAL REPAIR #1 -- the four missing announcement call sites are
        added (the v0.5.0 shape, repeated: an `if (ext.<name>?.enabled)`
        block per benchmark that pushes `logExternalBenchmarkEnabled(...)`).
        Expected: A flips RED (the roster now matches), B2 flips RED (the
        runtime announcement names all of them), B3 flips RED, D2 flips
        RED.  B stays GREEN -- the repair changes what is ANNOUNCED, not
        what is dispatched.
        => KILLED.
    M2  THE REAL REPAIR #2 -- a DIFFERENT repair shape: the announcement
        roster is DERIVED from the dispatch sites instead of being
        hand-listed (one source of truth).  Expected: A flips RED, B2
        flips RED, B3 flips RED, D2 flips RED.
        Killing only M1 would prove the suite measures a mechanism
        rather than the defect, so a second shape must also die.
        => KILLED.
    M3  A NEGATIVE CONTROL -- an inert comment.  Expected: the control
        state is UNCHANGED (all 14 GREEN).  => NEG-CONTROL PASS.
    M4  A SECOND NEGATIVE CONTROL, in a DIFFERENT file (a comment in the
        reporter).  It must also leave the control state UNCHANGED, which
        proves the matrix does not report RED for anything it touches.
        => NEG-CONTROL PASS.
    M5  A NEIGHBOUR FIX that is NOT this suite's subject: the config
        example gains the four missing slots (the SHIPPED-TEMPLATE plane).
        Expected: NO arm flips except the ones that pin the EXAMPLE
        (E2) -- the announcement plane is unchanged, so A/B2/B3/D2 stay
        GREEN.  It must SURVIVE as a scoped survivor, and the driver
        records why (R512-6: a scoped survivor is recorded, not smoothed).
    M6  A FIX-SHAPED MUTANT THAT DOES NOT REPAIR: the four missing
        benchmarks are added to DEFAULT_LOG_FORMAT only.  This is the
        "looks like the repair, changes nothing" shape (R461 / R463
        family) -- and it is THE one that matters here, because
        DEFAULT_LOG_FORMAT already carried all twelve, so this mutant is
        a no-op at the source level.  Expected: NO arm flips -- the
        announcement still does not name them, because nobody CALLS the
        helper for them.  It must SURVIVE, and its survival is the point:
        it proves the suite pins the OBSERVABLE (the announcement the
        operator reads), not the presence of a table entry.
    M7  A FIX-SHAPED MUTANT THAT LOOKS LIKE A REPAIR BUT CHANGES NOTHING
        OBSERVABLE: the four announcement sites are added, but they push
        into a LOCAL array that is never rendered.  Expected: NO arm
        flips for A/B2 (the rendered announcement is unchanged); the
        census arms that count the `enabled.push` sites in the SOURCE do
        flip (A2), which is precisely why the suite has BOTH a census arm
        and a runtime arm -- the census alone would call this a kill.
        It must SURVIVE as a scoped survivor, and the driver records it.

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
SUITE = 'tests/r556-external-dispatch-announcement-plane.test.ts'
EVALUATOR = 'src/core/evaluator.ts'
REPORTER = 'src/core/reporter.ts'
CONFIG_EXAMPLE = 'config.example.json'

OWNED = [EVALUATOR, REPORTER, CONFIG_EXAMPLE]

ARMS = {
    'A': 'the announcement roster omits 4 benchmarks that the product dispatches',
    'A2': 'the announcement roster is exactly the 8 v0.5.0 benchmarks',
    'B': "the operator's announcement names ONE of three benchmarks that all dispatch",
    'B2': 'the runtime announcement names NONE of the unannounced benchmarks',
    'B3': 'the pre-egress announcement is ABSENT when only unannounced benchmarks are enabled',
    'B4': 'the announcement PRECEDES the first score line -- it is the pre-egress record',
    'B5': 'the announcement that precedes the score line names only the announced one',
    'C': 'the shipped config example publishes only the 8 announced slots',
    'C2': 'the config example omits the 4 dispatched benchmarks',
    'D': 'the log helper already renders the 4 unannounced names',
    'D2': 'the log helper table already carries all 12 names',
    'E': 'the declared type surface declares the 4 unannounced benchmarks',
    'E2': 'the sibling tables (DEFAULT_API_BASE / the dispatch union) are already at 12',
    'F': 'the dispatch roster itself is 12 names, each dispatched once',
}
# On the DEFECTIVE tree: EVERY arm is GREEN (house style).
DEFECTIVE_CONTROL = {a: 'GREEN' for a in ARMS}

# The four v0.6.0 benchmarks that dispatch but are never announced.
UNANNOUNCED = [
    'lm_eval_task_conflict_resolver',
    'livebench_2026_h1_quarterly_v3',
    'artificial_analysis_stirrup_agent_framework_v1',
    'aa_agentperf_v2_agentic_workloads',
]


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
    """Run the R556 suite and return (arms, error)."""
    jest = _resolve_tool('jest')
    out_path = os.path.join(REPO, '_tmp', 'r556_matrix_result.json')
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

    # HARNESS MARKER: the runtime arms load the module under test with
    # `require()`, and ts-jest compiles at REQUIRE time.  A mutant that
    # breaks the module's TypeScript therefore does NOT fail the suite's
    # compile -- it throws inside the test, where the suite catches it and
    # re-throws it with the R556-HARNESS marker.  Without this check the
    # driver sees "some arms RED" and reports a BEHAVIOURAL verdict about
    # a mutant that never ran.  (M6 in the first run of this matrix was
    # exactly that: a TS1117 duplicate-key error reported as
    # "SURVIVOR-BROKEN".)
    harness_arms = []
    for assertion in suite_result.get('assertionResults', []):
        if assertion.get('status') != 'failed':
            continue
        # jest's `failureMessages` is an array of STRINGS, not of objects
        # (the `--json` shape differs from the in-process assertion shape).
        msgs = ' '.join(
            str(fm) for fm in assertion.get('failureMessages', [])
        )
        if 'R556-HARNESS' in msgs:
            m = re.search(r'arm ([A-Z][A-Z]?[0-9]?):', assertion.get('title', ''))
            if m:
                harness_arms.append(m.group(1))
    if harness_arms:
        return arms, 'HARNESS_MODULE_LOAD:' + ','.join(sorted(set(harness_arms)))

    return arms, None


# --------------------------------------------------------------- mutations

def _announcement_block_anchor():
    """The last announcement block in run() -- the insertion point."""
    return """      if (ext.process_aware_scoring?.enabled) {
        // v0.5.0 type 段真实化: surface process_agentic category.
        // v0.6.0 chain #9: subset/mode/agentic_benchmark/weights/anchor 内化到 helper
        enabled.push(logExternalBenchmarkEnabled('process_aware_scoring', ext.process_aware_scoring));
      }
"""


def m1_real_repair_add_four_announcement_sites(snap):
    """THE REAL REPAIR #1: add the four missing announcement call sites.

    This is the v0.5.0 shape, repeated: one `if (ext.<name>?.enabled)`
    block per benchmark that pushes `logExternalBenchmarkEnabled(...)`.
    """
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()
    needle = _announcement_block_anchor()
    assert src.count(needle) == 1, \
        'M1 announcement anchor not unique (%d)' % src.count(needle)

    extra = ''
    for name in UNANNOUNCED:
        extra += """      if (ext.%s?.enabled) {
        enabled.push(logExternalBenchmarkEnabled('%s', ext.%s));
      }
""" % (name, name, name)

    repl = needle + extra
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


def m2_real_repair_derive_roster_from_dispatch(snap):
    """THE REAL REPAIR #2: DERIVE the announcement roster from the
    dispatch sites -- a DIFFERENT shape from M1.

    Instead of four hand-written blocks, the announcement is computed from
    the same list the dispatch sites use.  The observable result is the
    same (all twelve are announced), but the SOURCE is shaped differently.
    Both must be killed -- killing only one proves the suite measures a
    mechanism rather than the defect.
    """
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()

    # Replace the whole hand-listed announcement chain with a derived one.
    # The chain runs from the first `if (ext.webdev_arena?.enabled)` to the
    # closing of the last block; anchor on the two ends.
    start_needle = "      if (ext.webdev_arena?.enabled) {"
    end_needle = """        enabled.push(logExternalBenchmarkEnabled('process_aware_scoring', ext.process_aware_scoring));
      }
"""
    si = src.index(start_needle)
    ei = src.index(end_needle)
    assert ei > si, 'M2 anchors out of order'

    derived = """      const _dispatchedNames = [
        'webdev_arena', 'terminal_bench', 'aa_omniscience', 'benchlm_agentic',
        'cyberseceval3', 'swe_bench_pro', 'long_context_cluster',
        'process_aware_scoring', 'lm_eval_task_conflict_resolver',
        'livebench_2026_h1_quarterly_v3',
        'artificial_analysis_stirrup_agent_framework_v1',
        'aa_agentperf_v2_agentic_workloads',
      ];
      for (const _n of _dispatchedNames) {
        const _cfg = (ext as unknown as Record<string, { enabled?: boolean } | undefined>)[_n];
        if (_cfg?.enabled) {
          enabled.push(logExternalBenchmarkEnabled(_n, _cfg));
        }
      }
"""
    src = src[:si] + derived + src[ei + len(end_needle):]
    open(p, 'w').write(src)


def m3_negative_control_comment(snap):
    """A NEGATIVE CONTROL -- an inert comment in the evaluator."""
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()
    needle = "  /**\n   * v0.5.0 dispatch: cyberseceval3 真实 fetch"
    repl = ("  // R556 negative control: an inert comment. Nothing below changes.\n"
            "  /**\n   * v0.5.0 dispatch: cyberseceval3 真实 fetch")
    assert src.count(needle) == 1, 'M3 anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


def m4_negative_control_comment_other_file(snap):
    """A SECOND NEGATIVE CONTROL, in a DIFFERENT file."""
    p = os.path.join(REPO, REPORTER)
    src = open(p).read()
    needle = "export function getDispatchTypeCell(result: EvaluationResult | undefined): string | null {"
    repl = ("// R556 negative control #2: an inert comment in a DIFFERENT file.\n"
            "export function getDispatchTypeCell(result: EvaluationResult | undefined): string | null {")
    assert src.count(needle) == 1, 'M4 anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


def m5_neighbour_fix_config_example_slots(snap):
    """A NEIGHBOUR FIX on a DIFFERENT plane: config.example.json gains the
    four missing slots.

    This is the SHIPPED-TEMPLATE plane (arm C2), NOT the announcement
    plane.  The announcement is unchanged, so A / B2 / B3 / D2 must stay
    GREEN.  It must SURVIVE as a scoped survivor -- only C2 flips, and
    the driver records why.
    """
    p = os.path.join(REPO, CONFIG_EXAMPLE)
    raw = open(p).read()

    anchor = """    "process_aware_scoring": {"""
    assert raw.count(anchor) == 1, 'M5 anchor not unique (%d)' % raw.count(anchor)

    slots = ''
    for idx, name in enumerate(UNANNOUNCED):
        comma = ',' if idx < len(UNANNOUNCED) - 1 else ''
        slots += """    "%s": {
      "enabled": false,
      "type": "agentic_coding",
      "api_base": "https://llm-benchmark.local/api/v1/%s/v1",
      "model_id": "your-model",
      "timeout_ms": 30000
    }%s
""" % (name, name, comma)

    # Insert the new slots just BEFORE the closing of the roadmap object,
    # i.e. right after the process_aware_scoring block.  Anchor on the
    # process_aware_scoring block's closing brace.
    close_anchor = """      "anchor_score": 75.0
    }
  },"""
    assert raw.count(close_anchor) == 1, 'M5 close anchor not unique (%d)' % raw.count(close_anchor)
    repl = """      "anchor_score": 75.0
    },
""" + slots + """  },"""
    raw = raw.replace(close_anchor, repl)
    open(p, 'w').write(raw)


def m6_fix_shaped_but_not_a_repair_log_format(snap):
    """A FIX-SHAPED mutant that does NOT repair: the log-helper table is
    EXTENDED for one of the four unannounced benchmarks.

    This is the "looks like the repair, changes nothing" shape (R461 /
    R463 family) -- and it is THE load-bearing one for this suite.

    The table ALREADY carried all twelve names, so a repair that merely
    TOUCHES the table cannot be the repair.  The mutation here changes
    the VALUE of one existing entry (the rendered dispatch type of
    `lm_eval_task_conflict_resolver`) -- a real, compiling source change
    that reaches nothing the operator reads, because that benchmark is
    never announced in the first place.

    It MUST SURVIVE: every arm that observes the OBSERVABLE stays GREEN.

    SHAPE NOTE (learned 2026-11-24): the first attempt at this arm ADDED
    the three missing keys to DEFAULT_LOG_FORMAT.  That is a TypeScript
    error (TS1117: an object literal cannot have multiple properties
    with the same name) because the keys were ALREADY there -- so the
    module failed to load and the driver reported a behavioural verdict
    about a mutant that never ran.  The suite now marks that case with
    the R556-HARNESS marker and the driver buckets it as a HARNESS.
    """
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()

    # The anchor must be UNIQUE.  `webdev_arena: 'agentic_coding',` and
    # `lm_eval_task_conflict_resolver: 'agentic_coding',` occur in BOTH
    # DEFAULT_DISPATCH_TYPE and DEFAULT_LOG_FORMAT -- so a two-line anchor
    # scoped to the VALUE is AMBIGUOUS (count == 2) and the first run of
    # this matrix died on `assert src.count(needle2) == 1`.
    #
    # The fix is to anchor on the WHOLE TABLE, which is unique because of
    # its `export const DEFAULT_LOG_FORMAT: Record<string, string> = {`
    # header, and to apply BOTH edits (the inert comment and the value
    # change) in ONE replacement.  Anchoring on the table rather than on a
    # value line is the general form of the rule: when two tables in the
    # same file carry the same ENTRY, the anchor must carry the table's
    # IDENTITY, not its content.
    #
    # The mutation CHANGES THE VALUE of one existing entry rather than
    # adding a key: adding a key that is already there is TS1117 (a
    # compile error, hence a HARNESS), and changing the value is a real
    # compiling source change that reaches nothing the operator reads.
    needle = """export const DEFAULT_LOG_FORMAT: Record<string, string> = {
  terminal_bench: 'agentic_coding',
  benchlm_agentic: 'agentic_fullstack',
  swe_bench_pro: 'agentic_swe',
  process_aware_scoring: 'process_agentic',
  long_context_cluster: 'long_context_retrieval',
  cyberseceval3: 'safety_evaluation',
  aa_omniscience: 'long_context_retrieval',
  webdev_arena: 'agentic_coding',
  lm_eval_task_conflict_resolver: 'agentic_coding',
  livebench_2026_h1_quarterly_v3: 'agentic_coding',
  artificial_analysis_stirrup_agent_framework_v1: 'agentic_coding',
  // v0.6.0 step-v6.0-16 (chain #22 12th real fetch extension): AA-AgentPerf v2 agentic workloads default agentic_coding
  aa_agentperf_v2_agentic_workloads: 'agentic_coding',
};"""
    repl = """export const DEFAULT_LOG_FORMAT: Record<string, string> = {
  terminal_bench: 'agentic_coding',
  benchlm_agentic: 'agentic_fullstack',
  // R556 M6: a fix-shaped mutation that reaches nothing -- the rendered
  // dispatch type of a benchmark that is NEVER ANNOUNCED changes, and no
  // arm that observes the announcement can see it.
  swe_bench_pro: 'agentic_swe',
  process_aware_scoring: 'process_agentic',
  long_context_cluster: 'long_context_retrieval',
  cyberseceval3: 'safety_evaluation',
  aa_omniscience: 'long_context_retrieval',
  webdev_arena: 'agentic_coding',
  lm_eval_task_conflict_resolver: 'safety_evaluation',
  livebench_2026_h1_quarterly_v3: 'agentic_coding',
  artificial_analysis_stirrup_agent_framework_v1: 'agentic_coding',
  // v0.6.0 step-v6.0-16 (chain #22 12th real fetch extension): AA-AgentPerf v2 agentic workloads default agentic_coding
  aa_agentperf_v2_agentic_workloads: 'agentic_coding',
};"""
    assert src.count(needle) == 1, 'M6 anchor not unique (%d)' % src.count(needle)
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


def m7_fix_shaped_local_array_never_rendered(snap):
    """A FIX-SHAPED mutant that LOOKS like a repair but changes nothing
    OBSERVABLE: the four announcement sites are added, but they push into
    a LOCAL array that is never rendered.

    The census arm (A2 -- "the source carries 8 announcement call sites")
    flips RED, because the source now has 12 `enabled.push` sites.  The
    RUNTIME arms (B2 -- the operator's announcement names the
    unannounced benchmarks) must stay GREEN, because the rendered
    announcement is unchanged.

    This arm is why the suite has BOTH a census arm and a runtime arm: the
    census alone would call this a kill and thereby bless a change that
    changes nothing about what the operator reads.  It MUST SURVIVE as a
    scoped survivor.
    """
    p = os.path.join(REPO, EVALUATOR)
    src = open(p).read()
    needle = _announcement_block_anchor()
    assert src.count(needle) == 1, 'M7 anchor not unique (%d)' % src.count(needle)

    extra = '      const _unrendered: string[] = [];\n'
    for name in UNANNOUNCED:
        extra += """      if (ext.%s?.enabled) {
        _unrendered.push(logExternalBenchmarkEnabled('%s', ext.%s));
      }
""" % (name, name, name)

    repl = needle + extra
    src = src.replace(needle, repl)
    open(p, 'w').write(src)


# Each mutant declares three sets:
#   kill    -- arms that MUST flip RED (the mutant repairs the defect)
#   survive -- arms that MUST stay GREEN (the mutant does NOT repair the
#              defect, and the suite must not be fooled into saying it did)
#   flip    -- arms that are EXPECTED to flip for a reason OTHER than the
#              repair (e.g. a census arm that counts SOURCE sites, or an
#              arm on a DIFFERENT plane that the neighbour fix touches)
#
# A mutant with neither kill nor survive is a NEGATIVE CONTROL: it must
# flip NOTHING.
#
# The `survive` sets are the load-bearing ones.  M6 and M7 are the shapes a
# naive suite would call a kill: M6 extends a table that was never missing,
# and M7 adds call sites whose output is never rendered.  Both change the
# SOURCE and neither changes what the operator reads -- so every arm that
# observes the OBSERVABLE must stay GREEN.
#
# WHY THE THIRD SET EXISTS (R556 method, L556-e): the driver's red-arm
# extractor must NEVER be guided by the expectation.  An arm that flips and
# is NOT in kill ∪ flip is a WRONG ARM, and it must be REPORTED -- not
# silently swallowed because it was not on the expected list.  The first
# run of this matrix reported "NEG-CONTROL FAIL" for M5 (a scoped
# neighbour fix that flipped C/C2) purely because there was no bucket for
# "flipped for a legitimate other-plane reason", and would equally have
# hidden a genuinely wrong arm.
MUTANTS = {
    'M1': ('REAL REPAIR -- the four missing announcement call sites are added',
           m1_real_repair_add_four_announcement_sites,
           {'kill': ['A', 'A2', 'B', 'B2', 'B3', 'B5'],
            'survive': ['D', 'D2', 'C', 'C2', 'E', 'E2', 'F', 'B4'],
            'flip': []}),
    'M2': ('REAL REPAIR (different shape) -- the announcement roster is derived from the dispatch sites',
           m2_real_repair_derive_roster_from_dispatch,
           {'kill': ['A', 'A2', 'B', 'B2', 'B3', 'B5'],
            'survive': ['D', 'D2', 'C', 'C2', 'E', 'E2', 'F', 'B4'],
            'flip': []}),
    'M3': ('NEGATIVE CONTROL -- an inert comment in the evaluator',
           m3_negative_control_comment,
           {'kill': [], 'survive': [], 'flip': []}),
    'M4': ('NEGATIVE CONTROL #2 -- an inert comment in a DIFFERENT file',
           m4_negative_control_comment_other_file,
           {'kill': [], 'survive': [], 'flip': []}),
    'M5': ('NEIGHBOUR FIX (different plane) -- config.example.json gains the 4 slots',
           m5_neighbour_fix_config_example_slots,
           {'kill': [],
            'survive': ['A', 'A2', 'B', 'B2', 'B3', 'B4', 'B5', 'D', 'D2', 'E', 'E2', 'F'],
            'flip': ['C', 'C2']}),
    'M6': ('FIX-SHAPED BUT NOT A REPAIR -- DEFAULT_LOG_FORMAT is extended',
           m6_fix_shaped_but_not_a_repair_log_format,
           {'kill': [], 'survive': list(ARMS), 'flip': []}),
    'M7': ('FIX-SHAPED BUT NOT A REPAIR -- the sites push into an unrendered local array',
           m7_fix_shaped_local_array_never_rendered,
           {'kill': [],
            'survive': ['B', 'B2', 'B3', 'B4', 'B5', 'D', 'D2', 'C', 'C2', 'E', 'E2', 'F'],
            'flip': ['A', 'A2']}),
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

            kill = expect['kill']
            survive = expect['survive']
            flip = expect.get('flip', [])

            # The `survive` set is checked FIRST: if an arm that observes the
            # OBSERVABLE flipped RED, the mutant is not a repair, whatever
            # else it did.  A mutant that repairs AND trips a survive arm is
            # a WRONG-ARM kill, not a clean one.
            survive_broken = [a for a in survive if arms.get(a) != 'GREEN']
            kill_missing = [a for a in kill if arms.get(a) != 'RED']

            # EVERY arm that flipped must be accounted for: it is either an
            # expected kill, an expected other-plane flip, or a WRONG ARM.
            # The wrong-arm set is computed by SUBTRACTING the expectation
            # from the OBSERVATION -- never by scanning the expectation for
            # matches.  (L556-e: an extractor guided by the expectation
            # silently hides an extra red arm.)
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

            # A scoped survivor that flipped a CENSUS arm but no OBSERVABLE
            # arm is the interesting case (M7): the source changed, the
            # behaviour did not.  Record it explicitly.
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

    out = os.path.join(REPO, '_tmp', 'r556_matrix_result.json')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, 'w') as f:
        json.dump(results, f, indent=2)
    print('\nMatrix result written to %s' % out)

    # ---------------------------------------------------------- overall verdict
    #
    # The driver's exit code IS its verdict.  A driver that always exits 0
    # is a driver whose verdict nobody reads.  The buckets:
    #   HARNESS / NOT-INJECTED  -- the mutant never ran; not a behavioural
    #                              verdict, and it does NOT count as a
    #                              survivor (R489 / R530 discipline).
    #   WRONG-ARM / *-PARTIAL / SURVIVOR-BROKEN / NEG-CONTROL FAIL
    #                           -- the matrix FAILED; the suite is not
    #                              trustworthy in this shape.
    #   KILLED                   -- a real repair died.
    #   SCOPED-SURVIVOR         -- a scoped survivor, recorded not smoothed.
    #   NEG-CONTROL PASS         -- an inert change flipped nothing.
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
        elif v.startswith('SCOPED-SURVIVOR'):
            counts['SCOPED-SURVIVOR'] += 1
        elif v == 'NEG-CONTROL PASS':
            counts['NEG-CONTROL PASS'] += 1
        else:
            counts['FAILED'] += 1
            failures.append('%s: %s' % (name, v))

    print('\n=== MATRIX VERDICT ===')
    print('KILLED=%d SCOPED-SURVIVOR=%d NEG-CONTROL PASS=%d FAILED=%d HARNESS=%d NOT-INJECTED=%d'
          % (counts['KILLED'], counts['SCOPED-SURVIVOR'],
             counts['NEG-CONTROL PASS'], counts['FAILED'],
             counts['HARNESS'], counts['NOT-INJECTED']))
    for f in failures:
        print('  FAILURE %s' % f)

    # The matrix passes when every mutant landed in a bucket that says what
    # it means, and no arm flipped that no expectation covers.
    ok = (counts['FAILED'] == 0 and counts['HARNESS'] == 0
          and counts['NOT-INJECTED'] == 0)
    print('VERDICT %s' % ('PASS' if ok else 'FAIL'))
    return 0 if ok else 5


if __name__ == '__main__':
    sys.exit(main())
