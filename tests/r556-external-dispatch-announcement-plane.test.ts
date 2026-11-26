/**
 * R556 -- the ANNOUNCEMENT plane: the external-benchmark dispatch roster the
 * operator is shown does not match the roster the product actually dispatches.
 *
 * R519 / R522 / R524 / R526 / R528 / R531 / R532 / R533 / R535 / R537 / R539 /
 * R546 / R548 / R551 / R553 audited the per-dimension SCORERS, the operator's
 * config file, and the LABEL plane.  R556 steps back to the ONE line the
 * operator sees BEFORE any benchmark runs, and asks:
 *
 *     "The console says which external benchmarks are enabled.  Is that the
 *      same set the product actually dispatches?"
 *
 * WHAT WAS MEASURED (through the real production class -- the real
 * `Evaluator.run()`, the real `dispatchExternalCall`, the real fetchers, the
 * real `logExternalBenchmarkEnabled` helper; nothing re-implements the
 * dispatch, the gating or the logging):
 *
 *   F1  THE DISPATCH ROSTER IS 12.  THE ANNOUNCEMENT ROSTER IS 8.
 *
 *       `src/core/evaluator.ts` `run()` has 12
 *       `await this.dispatchExternalCall(results, '<name>', ...)` sites:
 *         webdev_arena, cyberseceval3, aa_omniscience, terminal_bench,
 *         benchlm_agentic, swe_bench_pro, process_aware_scoring,
 *         long_context_cluster, lm_eval_task_conflict_resolver,
 *         livebench_2026_h1_quarterly_v3,
 *         artificial_analysis_stirrup_agent_framework_v1,
 *         aa_agentperf_v2_agentic_workloads
 *
 *       The announcement block -- the `if (ext.<name>?.enabled)` chain that
 *       fills `enabled[]` and is rendered by
 *       `logInfo('[v0.5.0 dispatch] external benchmarks enabled: ...')` --
 *       has only 8 of those names.  The four missing ones were added in
 *       v0.6.0 (chain #19 / #20 / #21 / #22) and their dispatch sites were
 *       added, but their ANNOUNCEMENT sites were not.
 *
 *       MEASURED against the real `Evaluator`: a config enabling
 *       `webdev_arena` + `lm_eval_task_conflict_resolver` +
 *       `livebench_2026_h1_quarterly_v3` performs THREE real outbound POSTs
 *       and the announcement names ONE of them.
 *
 *   F2  THE HELPER ALREADY HANDLES THE MISSING KEYS.  ONLY THE CALL SITES
 *       ARE MISSING.
 *
 *       `logExternalBenchmarkEnabled` (a pure function, exported) renders
 *       any of the 12 names correctly -- `DEFAULT_LOG_FORMAT` carries all
 *       12 entries, and the helper's key-specific switch has cases for the
 *       4 missing ones (lm_eval_task_conflict_resolver's `mode` /
 *       `dependency_groups`; livebench's `task` / `refresh_cadence` /
 *       `contamination_check`; stirrup's `language` / `framework_role`;
 *       aa_agentperf_v2's `agent_count` / `session_mode` / `gpu_hardware`).
 *       So the defect is NOT "the helper cannot render these" -- it is that
 *       nobody calls it for them.  This is the load-bearing distinction: a
 *       repair that only extended DEFAULT_LOG_FORMAT would change NOTHING
 *       observable, and a suite that only asserted "the helper renders the
 *       name" would be GREEN on the defective tree.
 *
 *   F3  SO THE OPERATOR IS TOLD THE WRONG THING, AND THE WRONG THING IS
 *       THE CONSERVATIVE DIRECTION.
 *
 *       The announcement is the operator's only pre-run visibility into
 *       which third-party endpoints the run will contact.  The 4 unannounced
 *       benchmarks are the ones that DO fire: `livebench_2026_h1_quarterly_v3`
 *       POSTs to `https://api.livebench.ai/v1/refresh/v3` (a real public
 *       host), `artificial_analysis_stirrup_agent_framework_v1` and
 *       `aa_agentperf_v2_agentic_workloads` POST to
 *       `https://api.artificialanalysis.ai/...` (a real public host), and
 *       `lm_eval_task_conflict_resolver` POSTs to the repo's own stub
 *       endpoint.  Three of the four contact a third party that is not
 *       mentioned in the announcement the operator reads before the run.
 *
 *   F4  THE PER-BENCHMARK SCORE LINE IS NOT A SUBSTITUTE.
 *
 *       Each dispatched benchmark does log its own
 *       `[<model>] <name> score: ...` line -- but that line is emitted
 *       AFTER the fetch returns, inside `dispatchV050External`, i.e. it is
 *       the RESULT, not the plan.  The announcement is the PLAN.  A run
 *       that fails to reach the endpoint still announces nothing, and an
 *       operator watching for "which external benchmarks are enabled" sees
 *       a roster that under-reports the egress by 4.
 *
 *   F5  THE SHIPPED CONFIG EXAMPLE UNDER-REPORTS THE SAME WAY.
 *
 *       `config.example.json` -- the file shipped in the npm package
 *       (`package.json` `files` includes it) -- publishes 8 slots, the same
 *       8 the announcement names, and omits the 4 that dispatch.  So an
 *       operator who copies the example file has no template for the 4
 *       benchmarks the product can actually run.  (The type layer declares
 *       48 slots; the other 36 are type-only and never dispatch, so they
 *       are NOT this defect -- the defect is the 4 that DO dispatch.)
 *
 * WHY THIS FILE DELIBERATELY DOES NOT DO
 *
 * It asserts no correct behaviour.  Each repair is a product decision:
 *
 *   F1/F3 -- add the 4 missing announcement sites (make the roster 12), or
 *            derive the announcement roster from the dispatch sites
 *            (one source of truth), or drop the announcement entirely.
 *   F5     -- add the 4 slots to config.example.json, or leave the example
 *            at 8 and document that the other 4 are opt-in-without-template.
 *
 * All are recorded father-gated.  Pinning the CURRENT behaviour makes each
 * decision visible and stops it drifting silently; when a policy lands, the
 * matching arm below is the RED that has to be updated.
 *
 * HARNESS NOTES (all measured on this file)
 *
 * 1. NO API KEY VALUE IS EVER PRINTED OR ASSERTED.  The model config
 *    carries an opaque placeholder; the fetch bodies are never inspected.
 * 2. NO REAL NETWORK CALL IS EVER MADE.  `global.fetch` is replaced with a
 *    recording stub for the whole suite; the "it really POSTs" arms assert
 *    on the RECORDED URL, never on a live response.
 * 3. THE LOG GATE IS REAL, NOT ASSUMED.  `shouldLog` in
 *    src/core/evaluator.ts is computed at MODULE LOAD
 *    (`process.env.NODE_ENV !== 'test' && !process.env.JEST_WORKER_ID`), so
 *    under jest it is ALWAYS false and the announcement can never be
 *    observed through the normal import path.  The runtime arms therefore
 *    load the module under test with `require()` AFTER deleting
 *    `JEST_WORKER_ID` and setting `NODE_ENV=production` -- the module-load
 *    order is part of the measurement, not an accident of it.  Arm (0)
 *    pins that the gate really is load-time.
 * 4. THE ANNOUNCEMENT ROSTER IS PARSED FROM THE REAL SOURCE, NOT
 *    TRANSCRIBED.  A hand-written list of the 8 names would be a second
 *    copy of the subject set, and a suite that pins its own copy proves
 *    nothing (R511 / R537 discipline).  The dispatch roster is parsed from
 *    the same file by the same regex the sibling R438 suite uses.
 */

import * as fs from 'fs';
import * as path from 'path';

const REPO = path.resolve(__dirname, '..');
const EVALUATOR = path.join(REPO, 'src/core/evaluator.ts');
const CONFIG_EXAMPLE = path.join(REPO, 'config.example.json');
const src = fs.readFileSync(EVALUATOR, 'utf-8');

/**
 * The DISPATCH roster: every `await this.dispatchExternalCall(results,
 * '<name>', ...)` site.  The regex is the same shape the sibling R438 suite
 * uses -- the name must sit INSIDE the call, not somewhere later in the
 * file.  (An unbounded `[\s\S]*?` probe is satisfied by any later
 * occurrence of the literal, which is the R438 trap.)
 */
const DISPATCH_RE = /await this\.dispatchExternalCall\(\s*results,\s*'([a-z_0-9]+)',/g;

/**
 * The ANNOUNCEMENT roster: the `if (ext.<name>?.enabled)` chain that fills
 * `enabled[]`.  Anchored on the `ext.` prefix so it cannot match an
 * unrelated `if (something?.enabled)` elsewhere in the file.
 */
const ANNOUNCE_RE = /if \(ext\.([a-z_0-9]+)\?\.enabled\)/g;

function roster(re: RegExp): string[] {
  re.lastIndex = 0;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) out.push(m[1]);
  return out;
}

const dispatchRoster = roster(DISPATCH_RE);
const announceRoster = roster(ANNOUNCE_RE);

const configExample = JSON.parse(fs.readFileSync(CONFIG_EXAMPLE, 'utf-8')) as {
  _external_benchmarks_roadmap?: Record<string, unknown>;
};
const configExampleSlots = Object.keys(configExample._external_benchmarks_roadmap ?? {}).filter(
  (k) => k !== '_comment',
);

/** The four v0.6.0 benchmarks that dispatch but are never announced. */
const UNANNOUNCED = [
  'lm_eval_task_conflict_resolver',
  'livebench_2026_h1_quarterly_v3',
  'artificial_analysis_stirrup_agent_framework_v1',
  'aa_agentperf_v2_agentic_workloads',
];

/** The eight benchmarks the announcement names (the original v0.5.0 set). */
const ANNOUNCED = [
  'webdev_arena',
  'terminal_bench',
  'aa_omniscience',
  'benchlm_agentic',
  'cyberseceval3',
  'swe_bench_pro',
  'long_context_cluster',
  'process_aware_scoring',
];

// --------------------------------------------------------------- helpers

interface RunOutcome {
  postedUrls: string[];
  announcement: string | null;
  scoreLines: string[];
}

/**
 * The marker a harness failure carries.  The mutation driver keys on it
 * to bucket a compile failure as a HARNESS rather than as a behavioural
 * verdict (R489 / R530 discipline).
 *
 * WHY THIS EXISTS: the runtime arms load the module under test with
 * `require()`, and ts-jest compiles the module at REQUIRE time.  So a
 * mutant that breaks the module's TypeScript does not fail the SUITE's
 * compile -- it throws at require, inside the test.  Without this marker
 * the driver sees "some arms RED" and reports a behavioural verdict about
 * a mutant that never ran.  That is exactly what happened to M6 in the
 * first run of this matrix.
 */
const HARNESS_MARKER = 'R556-HARNESS';

function loadEvaluatorModule(): { Evaluator: new (config: unknown, adapter: unknown) => { run(): Promise<unknown> } } {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../src/core/evaluator');
  } catch (err) {
    throw new Error(
      `${HARNESS_MARKER}: the module under test failed to load, so this arm ` +
        `cannot observe anything: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Drive the REAL `Evaluator.run()` with the given external-benchmark
 * roadmap, recording every outbound POST and every console line.
 *
 * The module under test is loaded with `require()` inside the call so that
 * `shouldLog` (computed at module load) sees a non-test environment.  A
 * fresh module registry is used per call via `jest.resetModules()` so the
 * second run is not served the first run's already-logged module.
 */
async function runWithRoadmap(roadmap: Record<string, unknown>): Promise<RunOutcome> {
  const prevEnv = process.env.NODE_ENV;
  const prevWorker = process.env.JEST_WORKER_ID;
  delete process.env.JEST_WORKER_ID;
  process.env.NODE_ENV = 'production';

  jest.resetModules();

  const { Evaluator } = loadEvaluatorModule();

  const originalFetch = global.fetch;
  const postedUrls: string[] = [];
  global.fetch = jest.fn().mockImplementation(async (url: unknown) => {
    postedUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => '{}',
    } as unknown as Response;
  });

  const lines: string[] = [];
  const origInfo = console.info;
  const origLog = console.log;
  console.info = (...args: unknown[]) => {
    lines.push(args.join(' '));
  };
  console.log = (...args: unknown[]) => {
    lines.push(args.join(' '));
  };

  try {
    const config = {
      models: [
        {
          name: 'r556-model',
          endpoint: 'https://model.invalid/v1',
          apiKey: 'r556-opaque-placeholder',
          type: 'openai',
          model: 'r556-model-1',
        },
      ],
      benchmarks: { dialogue: false, coding: false },
      _external_benchmarks_roadmap: roadmap,
    };
    await new Evaluator(config, {}).run();
  } finally {
    global.fetch = originalFetch;
    console.info = origInfo;
    console.log = origLog;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevWorker === undefined) delete process.env.JEST_WORKER_ID;
    else process.env.JEST_WORKER_ID = prevWorker;
  }

  return {
    postedUrls,
    announcement: lines.find((l) => l.includes('external benchmarks enabled')) ?? null,
    scoreLines: lines.filter((l) => l.includes('score:')),
  };
}

describe('r556 — the external-dispatch announcement plane', () => {
  // ------------------------------------------------------------- (0) CONTROL

  // (0) The load-time log gate.  The runtime arms below are only meaningful
  //     if `shouldLog` really is computed at module load and really is false
  //     under jest -- otherwise "the announcement was absent" could just mean
  //     "the suite looked in the wrong place".  Pinning it makes the runtime
  //     arms falsifiable.
  it('(0) arm A0: control -- the log gate is load-time and is OFF under jest', () => {
    expect(src).toMatch(
      /const shouldLog = process\.env\.NODE_ENV !== 'test' && !process\.env\.JEST_WORKER_ID;/,
    );
    // Under jest the gate is false: NODE_ENV==='test' makes the first
    // conjunct false regardless of JEST_WORKER_ID.
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.NODE_ENV !== 'test').toBe(false);
  });

  // (0b) The dispatch roster itself is 12 and contains no duplicate -- the
  //      subject set the rest of the suite reasons about.
  it('(0b) arm F: control -- the dispatch roster is 12 names, each dispatched once', () => {
    expect(dispatchRoster.length).toBe(12);
    expect(new Set(dispatchRoster).size).toBe(12);
  });

  // ---------------------------------------------------------------- (1) F1

  // (1) F1.  The dispatch roster and the announcement roster are DIFFERENT
  //     sets.  The difference is exactly the 4 v0.6.0 benchmarks.
  it('(1) arm A: the announcement roster omits 4 benchmarks that the product dispatches', () => {
    const missing = dispatchRoster.filter((n) => !announceRoster.includes(n));
    expect(missing.sort()).toEqual([...UNANNOUNCED].sort());
    // And nothing is announced that is not dispatched (the asymmetry is
    // one-directional: under-reporting, not over-reporting).
    expect(announceRoster.filter((n) => !dispatchRoster.includes(n))).toEqual([]);
  });

  // (1b) The announcement roster is exactly the original v0.5.0 eight.
  it('(1b) arm A2: the announcement roster is exactly the 8 v0.5.0 benchmarks', () => {
    expect([...announceRoster].sort()).toEqual([...ANNOUNCED].sort());
  });

  // ---------------------------------------------------------------- (2) F2

  // (2) F2.  THE LOAD-BEARING ARM.  The helper already renders the four
  //     missing names correctly -- so the defect is a MISSING CALL SITE, not
  //     a missing capability.  A suite that only asserted "the helper can
  //     render these" would be GREEN on the defective tree; this arm is
  //     what makes the repair's SHAPE observable.
  it('(2) arm D: the log helper already renders the 4 unannounced names -- the defect is the missing call site', () => {
    const { logExternalBenchmarkEnabled } = loadEvaluatorModule() as unknown as {
      logExternalBenchmarkEnabled: (name: string, ext: unknown) => string;
    };

    for (const name of UNANNOUNCED) {
      const rendered = logExternalBenchmarkEnabled(name, { enabled: true });
      // The helper KNOWS the name: it names it, and it applies the
      // key-specific suffix (mode=/deps=/task=/etc), which only a
      // key-specific `case` in the helper's switch can produce.
      expect(rendered).toContain(name);
      expect(rendered).toMatch(/^[\w_0-9]+\(type=/);
    }

  });

  // (2b) D2.  The helper's own table ALREADY carries all 12 names -- so
  //      "the table is missing an entry" is NOT the defect.  This arm is
  //      what makes arm M6 (a fix-shaped mutant that extends
  //      DEFAULT_LOG_FORMAT) a SURVIVOR rather than a kill: the table was
  //      never the thing that was missing.
  it('(2b) arm D2: the log helper table already carries all 12 dispatch names', () => {
    const logFormat = src.match(
      /export const DEFAULT_LOG_FORMAT: Record<string, string> = \{([\s\S]+?)\n\};/,
    );
    expect(logFormat).not.toBeNull();
    for (const name of dispatchRoster) {
      expect(logFormat![1]).toContain(`${name}:`);
    }
  });

  // ---------------------------------------------------------------- (3) F3

  // (3) F3.  RUNTIME PROOF.  Three real dispatch sites, ONE announcement.
  //     This is the arm that makes the defect a statement about the
  //     PRODUCT rather than about a text file.
  it('(3) arm B: three benchmarks dispatch real POSTs and the announcement names one', async () => {
    const outcome = await runWithRoadmap({
      webdev_arena: { enabled: true },
      lm_eval_task_conflict_resolver: { enabled: true },
      livebench_2026_h1_quarterly_v3: { enabled: true },
    });

    // Three real outbound POSTs happened.
    expect(outcome.postedUrls.length).toBe(3);
    expect(outcome.postedUrls).toContain('https://webdevarena.com/api/v1/eval');
    expect(outcome.postedUrls).toContain(
      'https://llm-benchmark.local/api/v1/lm_eval_task_conflict_resolver/v1',
    );
    expect(outcome.postedUrls).toContain('https://api.livebench.ai/v1/refresh/v3');

    // The announcement exists (so the operator IS told something) ...
    expect(outcome.announcement).not.toBeNull();
    // ... and it names exactly ONE of the three.
    const announced = outcome.announcement!;
    expect(announced).toContain('webdev_arena');
    expect(announced).not.toContain('lm_eval_task_conflict_resolver');
    expect(announced).not.toContain('livebench_2026_h1_quarterly_v3');
  });

  // (3b) The unannounced benchmark is the one that reaches a THIRD PARTY.
  //      The announcement is the operator's pre-run visibility into egress;
  //      a benchmark that contacts a public host without appearing in it is
  //      the sharpest form of the defect.
  it('(3b) arm B2: the unannounced livebench benchmark POSTs to a real third-party host', async () => {
    const outcome = await runWithRoadmap({
      livebench_2026_h1_quarterly_v3: { enabled: true },
    });

    expect(outcome.postedUrls).toEqual(['https://api.livebench.ai/v1/refresh/v3']);
    // A benchmark that fired, and produced its score line ...
    expect(outcome.scoreLines.length).toBe(1);
    expect(outcome.scoreLines[0]).toContain('livebench_2026_h1_quarterly_v3');
    // ... but was never announced.  Note the announcement is null here, not
    // merely incomplete: with only unannounced benchmarks enabled, the
    // operator sees NO roster at all.
    expect(outcome.announcement).toBeNull();
  });

  // ---------------------------------------------------------------- (4) F4

  // (4) F4.  THE ANNOUNCEMENT IS THE PRE-EGRESS RECORD, AND IT IS EMPTY
  //     WHEN THE RUN ONLY TOUCHES UNANNOUNCED BENCHMARKS.
  //
  //     The announcement block sits at the TOP of run(), before any
  //     dispatch, and it is guarded by `if (enabled.length > 0)`.  So when
  //     the ONLY enabled benchmarks are among the 4 unannounced ones, the
  //     guard is never satisfied and the operator's pre-run view of the
  //     egress is not merely incomplete -- it is ABSENT, while the run
  //     still reaches a third-party host.
  //
  //     The per-benchmark score line cannot substitute: it is emitted
  //     AFTER the fetch returns, and the fetchers catch their own errors
  //     and still return a QuestionScore, so the score line appears even
  //     when the endpoint was never reached.  It is a RESULT, not a PLAN.
  it('(4) arm B3: with only unannounced benchmarks enabled, the pre-egress announcement is ABSENT while a third-party host is still reached', async () => {
    const outcome = await runWithRoadmap({
      lm_eval_task_conflict_resolver: { enabled: true },
      livebench_2026_h1_quarterly_v3: { enabled: true },
    });

    // The run really reached a third-party host ...
    expect(outcome.postedUrls).toContain('https://api.livebench.ai/v1/refresh/v3');
    // ... and the operator was told NOTHING about it before the fact.
    expect(outcome.announcement).toBeNull();

    // The score line is not a substitute: it is a result line, and it
    // appears even for a benchmark that was never announced.
    expect(outcome.scoreLines.length).toBe(2);
    expect(outcome.scoreLines.some((l) => l.includes('livebench_2026_h1_quarterly_v3'))).toBe(true);
  });

  // (4b) THE ORDER ARM.  The announcement is emitted BEFORE the first
  //      score line -- it is the pre-egress record.  A reader of the log
  //      who wants to know "what will this run contact" reads the
  //      announcement, and the announcement under-reports by 4.
  it('(4b) arm B4: the announcement precedes the first score line -- it is the pre-egress record', async () => {
    const prevWorker = process.env.JEST_WORKER_ID;
    delete process.env.JEST_WORKER_ID;
    process.env.NODE_ENV = 'production';
    jest.resetModules();

    const { Evaluator } = loadEvaluatorModule();

    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation(async () => {
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '{}',
      } as unknown as Response;
    });

    const lines: string[] = [];
    const origInfo = console.info;
    const origLog = console.log;
    console.info = (...args: unknown[]) => {
      lines.push(args.join(' '));
    };
    console.log = (...args: unknown[]) => {
      lines.push(args.join(' '));
    };

    try {
      const config = {
        models: [
          {
            name: 'r556-model',
            endpoint: 'https://model.invalid/v1',
            apiKey: 'r556-opaque-placeholder',
            type: 'openai',
            model: 'r556-model-1',
          },
        ],
        benchmarks: { dialogue: false, coding: false },
        _external_benchmarks_roadmap: {
          webdev_arena: { enabled: true },
          livebench_2026_h1_quarterly_v3: { enabled: true },
        },
      };
      await new Evaluator(config, {}).run();
    } finally {
      global.fetch = originalFetch;
      console.info = origInfo;
      console.log = origLog;
      if (prevWorker === undefined) delete process.env.JEST_WORKER_ID;
      else process.env.JEST_WORKER_ID = prevWorker;
    }

    const announcementIdx = lines.findIndex((l) => l.includes('external benchmarks enabled'));
    const firstScoreIdx = lines.findIndex((l) => l.includes('score:'));
    expect(announcementIdx).toBeGreaterThanOrEqual(0);
    expect(firstScoreIdx).toBeGreaterThanOrEqual(0);
    // The announcement comes FIRST -- it is the plan, the score line is the
    // result.  So the under-report is in the plan the operator reads first.
    expect(announcementIdx).toBeLessThan(firstScoreIdx);
  });

  // (4c) B5.  The DEFECT half of what used to be arm B4.
  //
  // WHY B4 WAS SPLIT (R556, measured): the original B4 asserted BOTH the
  // ordering invariant (the announcement precedes the first score line --
  // which SURVIVES any repair) AND the defect fact (the announcement does
  // not name livebench -- which FLIPS RED under any repair).  A MIXED arm
  // cannot tell those two outcomes apart: under a real repair the arm
  // goes RED and the driver cannot say whether the ordering broke or the
  // defect was fixed.  That is the L556-b shape defect in the arm rather
  // than in the mutant, and it made the first run of this matrix report
  // M1/M2 as WRONG-ARM (B4 flipped and no expectation covered it).
  //
  // The split keeps BOTH properties observable and separately falsifiable:
  //   B4 -- the ORDERING invariant.  Must stay GREEN under every repair.
  //   B5 -- the DEFECT fact.      Must flip RED under a real repair.
  it('(4c) arm B5: the announcement that precedes the score line names only the announced one', async () => {
    const prevWorker = process.env.JEST_WORKER_ID;
    delete process.env.JEST_WORKER_ID;
    process.env.NODE_ENV = 'production';
    jest.resetModules();

    const { Evaluator } = loadEvaluatorModule();

    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation(async () => {
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '{}',
      } as unknown as Response;
    });

    const lines: string[] = [];
    const origInfo = console.info;
    const origLog = console.log;
    console.info = (...args: unknown[]) => {
      lines.push(args.join(' '));
    };
    console.log = (...args: unknown[]) => {
      lines.push(args.join(' '));
    };

    try {
      const config = {
        models: [
          {
            name: 'r556-model',
            endpoint: 'https://model.invalid/v1',
            apiKey: 'r556-...er',
            type: 'openai',
            model: 'r556-model-1',
          },
        ],
        benchmarks: { dialogue: false, coding: false },
        _external_benchmarks_roadmap: {
          webdev_arena: { enabled: true },
          livebench_2026_h1_quarterly_v3: { enabled: true },
        },
      };
      await new Evaluator(config, {}).run();
    } finally {
      global.fetch = originalFetch;
      console.info = origInfo;
      console.log = origLog;
      if (prevWorker === undefined) delete process.env.JEST_WORKER_ID;
      else process.env.JEST_WORKER_ID = prevWorker;
    }

    const announcementIdx = lines.findIndex((l) => l.includes('external benchmarks enabled'));
    expect(announcementIdx).toBeGreaterThanOrEqual(0);
    const announced = lines[announcementIdx];
    expect(announced).toContain('webdev_arena');
    expect(announced).not.toContain('livebench_2026_h1_quarterly_v3');
  });

  // ---------------------------------------------------------------- (5) F5

  // (5) F5.  The shipped config example publishes 8 slots -- the same 8 the
  //     announcement names -- and omits the 4 that dispatch.  So the
  //     operator has no template for a benchmark the product can run.
  it('(5) arm C: config.example.json publishes only the 8 announced slots, omitting the 4 dispatched ones', () => {
    expect(configExampleSlots.length).toBe(8);
    expect([...configExampleSlots].sort()).toEqual([...ANNOUNCED].sort());
  });

  // (5b) C2.  The example omits exactly the 4 benchmarks the product
  //      dispatches -- so an operator who copies the shipped example has
  //      no template for a benchmark the product can actually run.
  it('(5b) arm C2: the config example omits the 4 dispatched-but-unannounced benchmarks', () => {
    const missingFromExample = dispatchRoster.filter((n) => !configExampleSlots.includes(n));
    expect(missingFromExample.sort()).toEqual([...UNANNOUNCED].sort());
  });

  // (5b) The type layer DOES declare the four -- so this is not a "the
  //      feature does not exist" story.  The type surface is ahead of both
  //      the announcement and the shipped example.
  it('(5c) arm E: the declared type surface DOES declare the 4 unannounced benchmarks', () => {
    const typesSrc = fs.readFileSync(path.join(REPO, 'src/types/index.ts'), 'utf-8');
    const roadmapIdx = typesSrc.indexOf('export interface ExternalBenchmarkRoadmap');
    expect(roadmapIdx).toBeGreaterThan(0);
    const body = typesSrc.slice(roadmapIdx);
    for (const name of UNANNOUNCED) {
      expect(body).toMatch(new RegExp(`^\\s{2}${name}\\?: \\{`, 'm'));
    }
  });

  // ---------------------------------------------------------------- (6) SCOPE

  // (6) SCOPE.  The announcement's own sibling tables are already at 12 --
  //     only the ANNOUNCEMENT block lags.  This pins that the defect is
  //     narrow (one block), not systemic (every roster), so a repair that
  //     rewrites DEFAULT_LOG_FORMAT would be a no-op against the real
  //     subject.
  it('(6) arm E2: scope -- DEFAULT_API_BASE and DEFAULT_LOG_FORMAT are already at 12, only the announcement block lags', () => {
    const apiBase = src.match(/export const DEFAULT_API_BASE[^=]*= \{([\s\S]+?)\n\};/);
    expect(apiBase).not.toBeNull();
    const apiBaseKeys = apiBase![1].match(/^\s{2}([a-z_0-9]+):/gm) ?? [];
    expect(apiBaseKeys.length).toBe(12);

    // The declared union of the dispatch helper also carries all 12.
    const union = src.match(
      /private async dispatchExternalCall\(\s*results: EvaluationResult\[\],\s*benchmarkName:([\s\S]{0,3000}?),\s*fetcher:/,
    );
    expect(union).not.toBeNull();
    for (const name of dispatchRoster) {
      expect(union![1]).toContain(`'${name}'`);
    }
  });
});
