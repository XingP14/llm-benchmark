/**
 * R553 -- the LABEL plane: the operator's benchmark label is published on
 * the wire and never recorded on the result.
 *
 * R519 / R522 / R524 / R526 / R528 / R531 / R532 / R533 / R535 / R537 /
 * R539 / R546 / R548 audited the per-dimension SCORERS and the external
 * benchmark channel.  R551 stepped back to the operator's CONFIG FILE and
 * found two fields the harness publishes, documents and validates and never
 * reads (`concurrency`, `runs`).
 *
 * R553 asks the NEXT question in that family -- and it is a sharper one.
 * Not "is this field read?" but:
 *
 *     "The operator chose `subset: 'hard'` and `mode: 'weighted'`.
 *      The value goes ONTO THE WIRE.  Does it come BACK?"
 *
 * WHAT WAS MEASURED (through the REAL production classes -- the real
 * `Evaluator`, the real fetchers, the real `Reporter`; nothing
 * re-implements the dispatch, the fetch or the report rendering):
 *
 *   F1  `EvaluationResult.dispatchType` HAS FOUR READERS AND NO WRITER.
 *
 *       `src/types/index.ts:120` declares it on `EvaluationResult` and its
 *       own JSDoc says the value arrives "经 dispatchV050External helper
 *       接收后, 通过 QuestionScore.dispatchType 反向汇总至此" -- i.e. it
 *       claims the value is aggregated UPWARD from the per-question
 *       `QuestionScore.dispatchType` into the result.  The reporter reads
 *       it at 4 sites (`src/core/reporter.ts` x3 + `src/index.ts` x1) and
 *       renders a `(type=...)` subtitle.
 *
 *       MEASURED: driving the REAL `Evaluator` with `webdev_arena`
 *       enabled against a LOCAL http server, the pushed `QuestionScore`
 *       carries `dispatchType: 'agentic_fullstack'`, while the
 *       `EvaluationResult` it was pushed onto has `dispatchType:
 *       undefined`.  The aggregation step the JSDoc describes DOES NOT
 *       EXIST.  The four readers therefore read `undefined` forever, and
 *       `getDispatchTypeCell` returns `null` on every real evaluation.
 *
 *   F2  `QuestionScore.subset` / `.mode` / `.riskCategories` ARE THE SAME
 *       DEFECT, ONE LEVEL DOWN -- AND THEY ARE THE MORE INTERESTING HALF.
 *
 *       All three are declared on `QuestionScore`
 *       (`src/types/index.ts:143/145/147`), read by
 *       `findSubLabelScore` / `getSubLabel` in the reporter (which render a
 *       `[subset=...|mode=...|risk=...]` subtitle), and their own JSDoc
 *       says "由 dispatchV050External fetcher 从 cfg.subset ?? default 注入
 *       (后续 cron 步骤)" -- "injected by the fetcher ... (subsequent cron
 *       step)".  The "subsequent cron step" NEVER HAPPENED.
 *
 *       MEASURED: the operator's `subset` / `mode` / `risk_categories` DO
 *       reach the outbound POST body (they are the payload the remote
 *       benchmark actually selects its task set from) -- but they are NOT
 *       recorded on the returned `QuestionScore`.  The benchmark runs
 *       `subset: 'hard'` and the report cannot say so.
 *
 *   F3  SO THE PUBLISHED REPORT IS SILENT ABOUT WHICH BENCHMARK VARIANT
 *       PRODUCED THE SCORE -- AND THE OPERATOR CANNOT TELL TWO DIFFERENT
 *       EVALUATIONS APART.
 *
 *       The published artifacts are Markdown / HTML / CSV.  All three read
 *       `result.dispatchType` (the 4th read site is `src/index.ts`'s
 *       console summary).  With no writer, all three are silent.
 *
 *       MEASURED: with `terminal_bench` on `subset: 'hard'` and
 *       `process_aware_scoring` on `subset: 'commit_metrics', mode:
 *       'weighted'` and `cyberseceval3` on `risk_categories:
 *       ['fuzzing','malware_gen']`, the Markdown / HTML / CSV output
 *       contains NO `type=`, NO `subset=`, NO `mode=` and NO `risk=`
 *       substring at all -- and the four posted bodies DO carry
 *       `subset` / `mode` / `risk_categories`.
 *
 *   F4  THE DEFECT IS SILENT AND THE LOUD MODE GIVES FALSE CONFIDENCE.
 *
 *       The value is not lost in transit -- it is in the request body.  It
 *       is dropped on the way back.  The operator's `subset` changes what
 *       the remote benchmark evaluates, so two evaluations with DIFFERENT
 *       `subset` values can produce scores that are not comparable, and
 *       the published artifact carries no way to tell them apart.  This is
 *       R512's shape (a declared-but-unread field) in the one field family
 *       that R551 did not cover: not a knob that does nothing, but a knob
 *       whose EFFECT is real and UNRECORDED.
 *
 *   F5  A PASSING TEST IS WHY IT IS STILL THERE.
 *
 *       `tests/question-score-evaluation-result-dispatch-type-field.test.ts`
 *       asserts `expect(er.dispatchType).toBe('agentic_coding')` on a
 *       HAND-BUILT `EvaluationResult` literal -- it proves the FIELD
 *       EXISTS and can hold a value, and never that anything PUTS one
 *       there.  `tests/reporter-sub-label-helper.test.ts` does the same
 *       for `subset` / `mode` / `riskCategories`, hand-building
 *       `QuestionScore` literals.  Both suites are GREEN on the defective
 *       tree, and both would stay GREEN if the whole label plane were
 *       deleted from the product.
 *
 *       This is R551's methodological finding in its second generation: a
 *       test that only asserts PRESENCE/TYPE is not a defect detector --
 *       it is the reason the defect survives.  R551 proved it for
 *       `concurrency`; this round proves it for the label plane, where the
 *       preserved contract is stronger (the type is in the published npm
 *       package's `config.example.json`).
 *
 * HOUSE STYLE (shared with R535 / R537 / R539 / R546 / R548 / R551): every
 * arm PINS the observed defective behaviour, so the suite is GREEN on the
 * defective tree and a REPAIR flips the corresponding arm RED.  That is the
 * kill signal.  (This repo's CI runs the WHOLE jest suite, so a suite that
 * is RED on the defective tree would turn the release gate RED -- a CI
 * gate and a defect detector are different instruments.)
 */

import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { Evaluator } from '../src/core/evaluator';
import {
  Reporter,
  getDispatchTypeCell,
  getSubLabel,
  findSubLabelScore,
} from '../src/core/reporter';
import type { BenchmarkConfig, EvaluationResult, QuestionScore } from '../src/types';
import type { LLMAdapter } from '../src/adapters/adapter';

/**
 * The AST census arms need the compiler's own node types.  `typescript` is a
 * runtime dependency of this suite (the census parses src/ with the very
 * parser the compiler uses), and it is imported as a NAMESPACE so the type
 * guards (`ts.isReturnStatement`, ...) narrow the node type the way the
 * compiler narrows it -- a bare `require('typescript')` gives no types at
 * all, and a local `const ts` shadows the namespace.
 */
type TsNode = ts.Node;

const REPO = path.resolve(__dirname, '..');

const stubAdapter: LLMAdapter = {
  name: 'stub',
  chat: async () => 'stub answer long enough to pass a length check',
  getName: () => 'Stub',
} as unknown as LLMAdapter;

/** A local http server that answers the external-benchmark POST shape. */
async function withLocalServer<T>(
  fn: (base: string, posted: string[]) => Promise<T>
): Promise<T> {
  const posted: string[] = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      posted.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        elo_score: 800,
        pass_rate: 0.5,
        eval_id: 'r553-probe',
        safety_score: 70,
        coverage_rate: 0.5,
        accuracy_score: 90,
        hallucination_rate: 0.1,
        process_score: 55,
        terminal_bench_score: 60,
      }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  try {
    return await fn(`http://127.0.0.1:${port}`, posted);
  } finally {
    srv.close();
  }
}

/** Drive the REAL Evaluator with the four label-carrying benchmarks on. */
async function runRealEvaluation(): Promise<{
  result: EvaluationResult;
  posted: string[];
}> {
  return withLocalServer(async (base, posted) => {
    const config = {
      models: [{ name: 'm1', type: 'openai', endpoint: 'http://127.0.0.1:1/x', apiKey: 'k' }],
      benchmarks: { dialogue: false, coding: false },
      _external_benchmarks_roadmap: {
        webdev_arena: {
          enabled: true,
          type: 'agentic_fullstack',
          api_base: `${base}/wa`,
        },
        cyberseceval3: {
          enabled: true,
          type: 'safety_evaluation',
          api_base: `${base}/cse3`,
          risk_categories: ['fuzzing', 'malware_gen'],
        },
        terminal_bench: {
          enabled: true,
          type: 'agentic_coding',
          api_base: `${base}/tb`,
          subset: 'hard',
        },
        process_aware_scoring: {
          enabled: true,
          type: 'eval_harness',
          api_base: `${base}/pas`,
          subset: 'commit_metrics',
          mode: 'weighted',
        },
      },
    } as unknown as BenchmarkConfig;

    const ev = new Evaluator(config, stubAdapter);
    const results = await ev.run();
    return { result: results[0], posted };
  });
}

/** Strip comments so a census cannot be fooled by prose that names a token. */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function walkSrc(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSrc(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('R553 -- the LABEL plane: a published label with no writer', () => {
  describe('F1 -- EvaluationResult.dispatchType has four readers and no writer', () => {
    it('arm A: the real EvaluationResult carries NO dispatchType, while the score it holds DOES', async () => {
      const { result } = await runRealEvaluation();

      // The per-question score DOES carry the label -- 6d71bef wired it.
      const scoreTypes = result.scores.map((s) => s.dispatchType);
      expect(scoreTypes).toEqual([
        'agentic_fullstack',
        'safety_evaluation',
        'agentic_coding',
        'eval_harness',
      ]);

      // The result does NOT.  This is the defect, pinned.
      expect(result.dispatchType).toBeUndefined();
    });

    it('arm A2: NO live code anywhere in src/ assigns to a result-level dispatchType', () => {
      // An AST census, not a regex: a regex cannot tell a WRITE from a
      // READ, and cannot see an ES6 shorthand (`subset,`) at all -- which
      // is exactly how the M1 mutant slipped past the first version of
      // this arm (R464 / R461: a census that over-matches or under-matches
      // is a false finding, and the matrix is what catches it).
      //
      // The census uses the repository's OWN typescript, so it parses the
      // same way the compiler does.
      const offenders: string[] = [];
      let resultAssigns = 0;

      for (const f of walkSrc(path.join(REPO, 'src'))) {
        const text = fs.readFileSync(f, 'utf-8');
        const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true);
        const visit = (node: TsNode): void => {
          if (
            ts.isPropertyAccessExpression(node) &&
            node.name.text === 'dispatchType' &&
            node.parent &&
            ts.isBinaryExpression(node.parent) &&
            node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
          ) {
            resultAssigns++;
            const lc = sf.getLineAndCharacterOfPosition(node.getStart());
            offenders.push(`${path.relative(REPO, f)}:${lc.line + 1}`);
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }

      expect(resultAssigns).toBe(0);
      expect(offenders).toEqual([]);
    });

    it('arm A3: the reporter\'s result-level label helper returns null on a REAL evaluation', async () => {
      const { result } = await runRealEvaluation();
      expect(getDispatchTypeCell(result)).toBeNull();
    });
  });

  describe('F2 -- subset / mode / riskCategories go on the wire and do not come back', () => {
    it('arm B: the operator\'s subset / mode / risk_categories DO reach the outbound body', async () => {
      const { posted } = await runRealEvaluation();
      const bodies = posted.map((b) => JSON.parse(b) as Record<string, unknown>);

      const tb = bodies.find((b) => b.subset === 'hard');
      expect(tb).toBeDefined();
      expect(tb!.dispatch_type).toBe('agentic_coding');

      const pas = bodies.find((b) => b.subset === 'commit_metrics');
      expect(pas).toBeDefined();
      expect(pas!.mode).toBe('weighted');
      expect(pas!.dispatch_type).toBe('eval_harness');

      const cse3 = bodies.find((b) => b.risk_categories !== undefined);
      expect(cse3).toBeDefined();
      expect(cse3!.risk_categories).toBe('fuzzing,malware_gen');
    });

    it('arm B2: NONE of the returned QuestionScores record the label that was sent', async () => {
      const { result } = await runRealEvaluation();
      expect(result.scores).toHaveLength(4);

      // Every score comes back with the label ABSENT, even though the
      // label was in the request.  This is the defect, pinned.
      expect(result.scores.map((s) => s.subset)).toEqual([undefined, undefined, undefined, undefined]);
      expect(result.scores.map((s) => s.mode)).toEqual([undefined, undefined, undefined, undefined]);
      expect(result.scores.map((s) => s.riskCategories)).toEqual([undefined, undefined, undefined, undefined]);
    });

    it('arm B3: NO live code in src/ returns a QuestionScore that carries subset / mode / riskCategories', () => {
      // An AST census over RETURNED object literals -- the only place a
      // QuestionScore can be constructed.
      //
      // The FIRST version of this arm was a regex over `key: value` lines,
      // and the M1 mutant (an ES6 SHORTHAND write, `subset,`) slipped
      // straight past it.  The matrix caught it (R464: a census that
      // under-matches is a false finding).  The AST sees both shapes.
      const offenders: string[] = [];
      let returnedLabelWrites = 0;

      for (const f of walkSrc(path.join(REPO, 'src'))) {
        const text = fs.readFileSync(f, 'utf-8');
        const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true);
        const visit = (node: TsNode): void => {
          if (
            ts.isReturnStatement(node) &&
            node.expression &&
            ts.isObjectLiteralExpression(node.expression)
          ) {
            for (const p of node.expression.properties) {
              const name = ts.isShorthandPropertyAssignment(p)
                ? p.name.text
                : ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)
                  ? p.name.text
                  : null;
              if (!name) continue;
              if (name === 'subset' || name === 'mode' || name === 'riskCategories') {
                returnedLabelWrites++;
                const lc = sf.getLineAndCharacterOfPosition(p.getStart());
                offenders.push(`${path.relative(REPO, f)}:${lc.line + 1} ${name}`);
              }
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }

      expect(returnedLabelWrites).toBe(0);
      expect(offenders).toEqual([]);
    });

    it('arm B4: the sub-label helper finds nothing on a REAL evaluation', async () => {
      const { result } = await runRealEvaluation();
      expect(findSubLabelScore(result.scores)).toBeUndefined();
      expect(getSubLabel(findSubLabelScore(result.scores))).toBeNull();
    });
  });

  describe('F3 -- the published artifacts are silent about the label', () => {
    it('arm C: the published Markdown / HTML / CSV carry NO label at all', async () => {
      const { result } = await runRealEvaluation();

      const md = Reporter.generateMarkdown([result]);
      const html = Reporter.generateHTML([result]);
      const csv = Reporter.generateCSV([result]);

      // The label the operator set -- and which the remote benchmark used
      // to pick its task set -- is absent from every published artifact.
      expect(md).not.toContain('type=');
      expect(md).not.toContain('subset=');
      expect(md).not.toContain('mode=');
      expect(md).not.toContain('risk=');

      expect(html).not.toContain('type=');
      expect(html).not.toContain('subset=');
      expect(html).not.toContain('risk=');

      expect(csv).not.toContain('type=');
      expect(csv).not.toContain('subset=');
    });

    it('arm C2: two evaluations with DIFFERENT labels publish IDENTICAL artifacts', async () => {
      const build = async (subset: string) => {
        return withLocalServer(async (base) => {
          const config = {
            models: [{ name: 'm1', type: 'openai', endpoint: 'http://127.0.0.1:1/x', apiKey: 'k' }],
            benchmarks: { dialogue: false, coding: false },
            _external_benchmarks_roadmap: {
              terminal_bench: {
                enabled: true,
                type: 'agentic_coding',
                api_base: `${base}/tb`,
                subset,
              },
            },
          } as unknown as BenchmarkConfig;
          const ev = new Evaluator(config, stubAdapter);
          const results = await ev.run();
          return results[0];
        });
      };

      const hard = await build('hard');
      const lite = await build('lite');

      // The remote benchmark would have evaluated DIFFERENT task sets.
      // The published artifacts are byte-identical -- the operator cannot
      // tell the two evaluations apart.
      const strip = (s: string) => s.replace(/\d{4}-\d{2}-\d{2}[^|]*/g, 'TS').replace(/[\d.]+s/g, 'Ds');
      expect(strip(Reporter.generateCSV([hard]))).toBe(strip(Reporter.generateCSV([lite])));
      expect(strip(Reporter.generateMarkdown([hard]))).toBe(strip(Reporter.generateMarkdown([lite])));
    });
  });

  describe('F4 -- a PASSING test is why the defect survives', () => {
    it('arm D: the shipped type-layer test proves PRESENCE, never a writer', () => {
      const p = path.join(REPO, 'tests', 'question-score-evaluation-result-dispatch-type-field.test.ts');
      const src = fs.readFileSync(p, 'utf-8');
      // It asserts the field holds a value on a HAND-BUILT literal.
      expect(src).toContain('expect(er.dispatchType).toBe(');
      // And it never drives the real Evaluator.
      expect(src).not.toContain('new Evaluator(');
      expect(src).not.toContain('.run()');
    });

    it('arm D2: the shipped sub-label test proves PRESENCE, never a writer', () => {
      const p = path.join(REPO, 'tests', 'reporter-sub-label-helper.test.ts');
      const src = fs.readFileSync(p, 'utf-8');
      expect(src).toContain('getSubLabel(');
      // Hand-built QuestionScore literals only -- no real evaluation.
      expect(src).not.toContain('new Evaluator(');
    });

    it('arm D3: the shipped reporter test proves the RESULT-level label renders -- never that it is set', () => {
      const p = path.join(REPO, 'tests', 'reporter-5dim-dispatch-type-cell.test.ts');
      const src = fs.readFileSync(p, 'utf-8');
      expect(src).toContain('getDispatchTypeCell');
      expect(src).not.toContain('new Evaluator(');
    });
  });

  describe('F5 -- the contract is PUBLISHED, not merely internal', () => {
    it('arm E: config.example.json (shipped in the npm package) publishes the labels', () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf-8'));
      expect(pkg.files).toContain('config.example.json');

      const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'config.example.json'), 'utf-8'));
      const ext = cfg._external_benchmarks_roadmap as Record<string, Record<string, unknown>>;

      // The operator's published config offers `subset` on several
      // benchmarks and `mode` / `risk_categories` on others.
      const withSubset = Object.entries(ext).filter(([, v]) => v && v.subset !== undefined);
      expect(withSubset.length).toBeGreaterThan(0);

      const withMode = Object.entries(ext).filter(([, v]) => v && v.mode !== undefined);
      expect(withMode.length).toBeGreaterThan(0);

      const withRisk = Object.entries(ext).filter(([, v]) => v && v.risk_categories !== undefined);
      expect(withRisk.length).toBeGreaterThan(0);
    });

    it('arm E2: the declared type surface documents the value as INJECTED BY THE FETCHER', () => {
      const src = fs.readFileSync(path.join(REPO, 'src', 'types', 'index.ts'), 'utf-8');
      // The JSDoc PROMISES a writer that does not exist.
      expect(src).toContain('由 dispatchV050External fetcher 从 cfg.subset ?? default 注入');
      // And it promises a result-level aggregation that does not exist.
      expect(src).toContain('通过 QuestionScore.dispatchType 反向汇总至此');
    });

    it('arm E3: the result-level aggregation the JSDoc describes has no implementation', () => {
      const files = walkSrc(path.join(REPO, 'src'));
      // Look for ANY code that would lift a per-question label onto the
      // result: an assignment to `result.dispatchType`, or a spread of a
      // score onto the result.
      const hits: string[] = [];
      for (const f of files) {
        const live = stripComments(fs.readFileSync(f, 'utf-8'));
        if (/result\s*\.\s*dispatchType\s*=/.test(live)) hits.push(path.relative(REPO, f));
        if (/\.\.\.\s*score\b/.test(live)) hits.push(`${path.relative(REPO, f)} (score spread)`);
      }
      expect(hits).toEqual([]);
    });
  });

  describe('F6 -- POSITIVE CONTROL: a label that IS recorded does render', () => {
    it('arm F: a hand-built result WITH a label renders the subtitle (so the readers work)', () => {
      const dims = {
        dialogue: { total: 80, count: 1, average: 80, details: { x: 80 } },
        coding: { total: 70, count: 1, average: 70, details: { x: 70 } },
      };
      const result: EvaluationResult = {
        modelName: 'm1',
        model: { name: 'm1' } as never,
        totalScore: 75,
        duration: 1000,
        scores: [],
        dimensions: dims as never,
        timestamp: new Date('2026-11-21T03:30:00+08:00'),
        dispatchType: 'agentic_coding' as never,
      };

      // The READERS are fine.  They are fed by nothing.
      expect(getDispatchTypeCell(result)).toBe(' (type=agentic_coding)');
      expect(Reporter.generateMarkdown([result])).toContain('m1 (type=agentic_coding)');
      expect(Reporter.generateHTML([result])).toContain('(type=agentic_coding)');
    });

    it('arm F2: a hand-built score WITH subset/mode/risk renders the sub-label', () => {
      const qs: QuestionScore = {
        questionId: 'q',
        category: 'c',
        score: 50,
        dimension: 'coding',
        modelOutput: '',
        detail: '',
        subset: 'verified',
        mode: 'commit_count',
        riskCategories: ['fuzzing', 'malware_gen'],
      };
      expect(getSubLabel(qs)).toBe(' [subset=verified|mode=commit_count|risk=fuzzing+malware_gen]');
      expect(findSubLabelScore([qs])).toBe(qs);
    });

    it('arm F3: the readers and the writers are on DIFFERENT LAYERS -- the positive control proves the gap', async () => {
      const { result } = await runRealEvaluation();
      // The score layer HAS the label.
      expect(result.scores.some((s) => s.dispatchType !== undefined)).toBe(true);
      // The result layer does NOT.
      expect(result.dispatchType).toBeUndefined();
      // The reader is fine either way.
      expect(getDispatchTypeCell(result)).toBeNull();
    });
  });
});
