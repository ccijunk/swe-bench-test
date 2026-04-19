# SWE-bench Evaluation Integration Design

## Summary

Add explicit evaluation modes to the SWE-bench workflow so the user can:
- run patch generation only (current behavior)
- run evaluation only from an existing results directory
- run patch generation and evaluation in one command

When evaluation is enabled, the runner will execute the official SWE-bench harness and merge benchmark results into `report.json` so the report shows both runner output and evaluation outcome.

## Goals

- Make it clear that a generated patch is not the same as a passing benchmark result.
- Keep evaluation opt-in.
- Preserve the existing runner flow and artifacts.
- Add per-instance evaluation details and a run-level overview.

## Non-Goals

- Automatic evaluation on every run.
- Changing SWE-bench harness behavior.
- Reworking the model loop or patch generation logic.

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                      CLI (index.ts)                      │
├─────────────────────────────────────────────────────────┤
│  --evaluate      → runner → evaluate → merge report     │
│  --evaluate-only → skip runner → evaluate → merge       │
│  (default)       → runner only                          │
└─────────────────────────────────────────────────────────┘
         │                    │                    │
         ▼                    ▼                    ▼
   ┌──────────┐         ┌──────────┐         ┌──────────┐
   │ runner.ts│         │evaluate.ts│        │ report.ts│
   │(unchanged)│         │(new)      │        │(extended)│
   └──────────┘         └──────────┘         └──────────┘
```

The runner remains unchanged. Evaluation is a separate phase that runs after patch generation completes.

## CLI Behavior

`swebench/index.ts` gains explicit evaluation flags:

| Flag | Behavior |
|------|----------|
| `--evaluate` | Run runner, then invoke official harness, merge results |
| `--evaluate-only <run-dir>` | Skip runner, read predictions.jsonl from given dir, run harness |
| `--eval-method <method>` | Evaluation method: `python` (default) or `docker` |
| (no eval flags) | Current behavior: runner only, eval_status = "pending" |

### Examples

```bash
# Current behavior (no evaluation)
bun swebench/index.ts --model anthropic/claude-sonnet-4-20250514

# Run with evaluation
bun swebench/index.ts --model anthropic/claude-sonnet-4-20250514 --evaluate

# Re-run evaluation on existing run
bun swebench/index.ts --evaluate-only ./swebench/results/2026-04-18-abc123

# Use Docker for evaluation
bun swebench/index.ts --model anthropic/claude-sonnet-4-20250514 --evaluate --eval-method docker
```

## Components

### New: `evaluate.ts`

Primary functions:

- `runEvaluation(runDir: string, dataset: string, method: "python" | "docker"): Promise<EvaluationOutput>`
  - Validates predictions.jsonl exists and is non-empty
  - Invokes harness via Python CLI or Docker container
  - Captures raw output for debugging
  - Returns parsed evaluation results

- `parseEvaluationOutput(rawOutput: string): EvalInstanceResult[]`
  - Parses harness JSON output (harness outputs JSON array with `{instance_id, resolved, error}` per instance)
  - Maps harness instance results to our schema
  - Handles both success and error cases from harness

- `mergeEvaluationResults(report: RunReport, evalResults: EvalInstanceResult[]): RunReport`
  - Updates each instance's eval_status based on harness result
  - Computes aggregate stats: passed, failed, eval_error, passRate
  - Preserves runner-only fields unchanged

### Modified: `types.ts`

Extended `InstanceResult`:

```ts
interface InstanceResult {
  instance_id: string
  status: "patched" | "empty_patch" | "timeout" | "error"
  patch?: string
  error?: string
  duration: number
  retries: number
  // New fields:
  eval_status: "passed" | "failed" | "error" | "pending"
  eval_error?: string
}
```

Extended `RunReport.stats`:

```ts
interface RunReport {
  // existing fields...
  stats: {
    total: number
    completed: number
    patched: number
    empty_patch: number
    timeout: number
    error: number
    avgDuration: number
    // New fields:
    evaluated: number    // count of instances actually evaluated
    passed: number       // count of instances that passed harness
    failed: number       // count of instances that failed harness
    eval_error: number   // count of instances with evaluation errors
    passRate: number     // passed / evaluated * 100
  }
}
```

New evaluation-related types:

```ts
interface EvaluationOutput {
  rawOutput: string      // harness stdout/stderr for debugging
  results: EvalInstanceResult[]
  duration: number       // total evaluation time
}

interface EvalInstanceResult {
  instance_id: string
  resolved: boolean      // true = passed harness tests
  error?: string         // harness error if any
}
```

### Modified: `index.ts`

Add new CLI options:

```ts
const { values } = parseArgs({
  options: {
    // existing options...
    evaluate: { type: "boolean", default: false },
    evaluate_only: { type: "string" },
    eval_method: { type: "string", default: "python" },
  },
})
```

Flow changes:

1. If `--evaluate-only` is set:
   - Skip runner execution entirely
   - Load predictions.jsonl from the specified run directory
   - If report.json exists in the run directory, load it; otherwise create a minimal report with all instances having status "patched" (inferred from predictions.jsonl)
   - Invoke evaluation harness
   - Merge results into that run's report.json

2. If `--evaluate` is set:
   - Run runner as normal
   - After runner completes, invoke evaluation harness
   - Merge evaluation results into report.json

3. Otherwise:
   - Run runner as normal (current behavior)
   - Report has eval_status = "pending" for all instances

### Modified: `report.ts`

`generateReport()` accepts optional evaluation results:

```ts
interface ReportInput {
  // existing fields...
  evalResults?: EvalInstanceResult[]
}

export function generateReport(input: ReportInput): RunReport {
  // existing stats computation...
  
  // If evalResults provided, compute eval stats
  const evaluated = evalResults ? evalResults.length : 0
  const passed = evalResults ? evalResults.filter(r => r.resolved).length : 0
  const failed = evalResults ? evalResults.filter(r => !r.resolved && !r.error).length : 0
  const eval_error = evalResults ? evalResults.filter(r => r.error).length : 0
  const passRate = evaluated > 0 ? (passed / evaluated) * 100 : 0
  
  // Merge eval_status into instance results
  const mergedResults = results.map(r => {
    const evalMatch = evalResults?.find(e => e.instance_id === r.instance_id)
    if (!evalMatch) {
      return { ...r, eval_status: evalResults ? "error" : "pending", eval_error: "No matching evaluation result" }
    }
    if (evalMatch.error) {
      return { ...r, eval_status: "error", eval_error: evalMatch.error }
    }
    return { ...r, eval_status: evalMatch.resolved ? "passed" : "failed" }
  })
  
  return { ...report, stats: { ...stats, evaluated, passed, failed, eval_error, passRate }, results: mergedResults }
}
```

`formatReportText()` adds evaluation section when present:

```ts
// After runner stats section, if evaluation was run:
if (report.stats.evaluated > 0) {
  lines.push("-".repeat(60))
  lines.push("Evaluation Results")
  lines.push("-".repeat(60))
  lines.push(`Evaluated:    ${report.stats.evaluated}`)
  lines.push(`Passed:       ${report.stats.passed} (${report.stats.passRate.toFixed(1)}%)`)
  lines.push(`Failed:       ${report.stats.failed}`)
  lines.push(`Eval Errors:  ${report.stats.eval_error}`)
}
```

## Data Flow

### Normal Run (No Evaluation)

```
runner.ts                report.ts
    │                        │
    ▼                        ▼
predictions.jsonl    report.json
                         │
                         ▼
                 eval_status: "pending"
```

### Run with --evaluate

```
runner.ts      evaluate.ts         report.ts
    │              │                   │
    ▼              ▼                   ▼
predictions.jsonl → harness → merge → report.json
                         │
                         ▼
                 eval_status: "passed"/"failed"/"error"
                 evaluation.json (raw harness output)
```

### Run with --evaluate-only

```
evaluate.ts              report.ts
    │                       │
    ▼                       ▼
predictions.jsonl → harness → merge → report.json
   (from dir)        │
                     ▼
             evaluation.json
```

## Evaluation Harness Integration

### Python CLI Method

Invoke via subprocess:

```bash
python -m swebench.evaluate \
  --predictions_file <predictions.jsonl> \
  --swe_bench_tasks <dataset_name> \
  --log_dir <run_dir>/eval_logs \
  --test_all
```

The harness outputs a JSON results file. Parse this to extract per-instance `resolved` status.

### Docker Method

Use official SWE-bench Docker image:

```bash
docker run --rm \
  -v <run_dir>/predictions.jsonl:/predictions.jsonl \
  -v <run_dir>/eval_logs:/eval_logs \
  swe-bench:latest \
  evaluate --predictions_file /predictions.jsonl --dataset <dataset>
```

### Method Selection Logic

1. Check if `swebench` Python package is available
2. If yes, use Python CLI (default, faster)
3. If no, use Docker (requires Docker installed)
4. If neither available, error clearly

## Evaluation Output Storage

Store harness output alongside run artifacts:

- `evaluation.json` - parsed evaluation results (structured)
- `evaluation.log` - raw harness stdout/stderr (for debugging)
- `eval_logs/` - harness-generated logs per instance

These files are only created when evaluation runs.

## Error Handling

| Condition | Action |
|-----------|--------|
| predictions.jsonl missing | Error: "No predictions found, cannot evaluate" |
| predictions.jsonl empty | Warning: "No patches to evaluate", skip evaluation |
| report.json missing (evaluate-only) | Create minimal report from predictions.jsonl entries |
| Harness exits non-zero | Save output to evaluation.log, mark eval_status = "error" for all instances |
| Instance in results but not in eval output | Mark that instance eval_status = "error" |
| Python package unavailable | Fall back to Docker, or error if Docker also unavailable |
| Docker unavailable | Error: "Neither Python swe-bench nor Docker available for evaluation" |

## Testing

### Unit Tests

1. `parseEvaluationOutput()` - test with mock harness JSON outputs:
   - All passed scenario
   - All failed scenario
   - Mixed results with errors
   - Malformed JSON handling

2. `mergeEvaluationResults()` - test schema correctness:
   - Runner-only report (no eval results) → all pending
   - Full evaluation → correct pass/fail/error counts
   - Partial match → unmatched instances get "error"

### Integration Tests

1. `--evaluate` flag triggers evaluation phase after runner
2. `--evaluate-only` skips runner, reads existing predictions.jsonl
3. Report serialization works with new eval fields
4. Python CLI method works when swe-bench installed
5. Docker method works as fallback

### Manual Verification

1. Run smoke test (2 instances) with --evaluate
2. Verify report.json shows both runner and eval stats
3. Verify evaluation.log contains harness output
4. Re-run evaluation with --evaluate-only on same directory

## Implementation Notes

1. **Runner status vs eval status**: These are separate concepts. "patched" means a non-empty patch was produced. "passed" means the patch passed the benchmark harness tests.

2. **Backward compatibility**: The report schema extends existing fields. Old code reading report.json will ignore new eval fields. The runner remains unchanged.

3. **Opt-in only**: Evaluation is never automatic. User must explicitly request it with --evaluate or --evaluate-only.

4. **Harness independence**: We do not modify SWE-bench harness behavior. We invoke it as-is and parse its output.

5. **Run directory as unit**: All artifacts for a run are in one directory: predictions.jsonl, report.json, logs/, and when evaluated: evaluation.json, evaluation.log, eval_logs/.