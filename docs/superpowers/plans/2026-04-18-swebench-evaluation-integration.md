# SWE-bench Evaluation Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add evaluation modes to SWE-bench workflow so users can run patch generation only, evaluation only from existing results, or both in one command.

**Architecture:** Evaluation is a separate phase after runner. New `evaluate.ts` module handles harness execution. Types extended with eval_status fields. CLI gets new flags. Runner unchanged.

**Tech Stack:** Bun/TypeScript, subprocess for harness invocation, Python swe-bench package or Docker container.

---

## File Structure

| File | Action | Responsibility |
|------|--------|----------------|
| `types.ts` | Modify | Add eval_status, eval_error to InstanceResult; add eval stats to RunReport.stats |
| `evaluate.ts` | Create | Harness execution, output parsing, result merging |
| `report.ts` | Modify | Handle eval results in generateReport and formatReportText |
| `runner.ts` | Modify | Add eval_status: "pending" to all instance results |
| `index.ts` | Modify | Add --evaluate, --evaluate-only, --eval-method CLI flags and flow |
| `evaluate.test.ts` | Create | Unit tests for parseEvaluationOutput, mergeEvaluationResults |

---

### Task 1: Extend Types with Evaluation Fields

**Files:**
- Modify: `types.ts:49-91`

- [ ] **Step 1: Add eval_status and eval_error to InstanceResult**

```typescript
/** Result for a single instance */
export interface InstanceResult {
  instance_id: string
  /** 
   * patched: generated a non-empty patch (does NOT mean fix is correct)
   * empty_patch: session completed but no changes made
   * timeout: worker timeout before session idle
   * error: exception during processing
   */
  status: "patched" | "empty_patch" | "timeout" | "error"
  patch?: string
  error?: string
  duration: number
  retries: number
  /** Evaluation status from SWE-bench harness */
  eval_status: "passed" | "failed" | "error" | "pending"
  /** Error from evaluation harness if eval_status is "error" */
  eval_error?: string
}
```

- [ ] **Step 2: Add evaluation stats to RunReport.stats**

```typescript
/** Run report */
export interface RunReport {
  runId: string
  model: string
  dataset: string
  agent?: string
  startTime: number
  endTime: number
  stats: {
    total: number
    completed: number
    patched: number
    empty_patch: number
    timeout: number
    error: number
    avgDuration: number
    /** Count of instances actually evaluated */
    evaluated: number
    /** Count of instances that passed harness tests */
    passed: number
    /** Count of instances that failed harness tests */
    failed: number
    /** Count of instances with evaluation errors */
    eval_error: number
    /** Pass rate percentage (passed / evaluated * 100) */
    passRate: number
  }
  results: InstanceResult[]
}
```

- [ ] **Step 3: Add evaluation-related types**

```typescript
/** Output from evaluation harness */
export interface EvaluationOutput {
  /** Raw harness stdout/stderr for debugging */
  rawOutput: string
  /** Per-instance evaluation results */
  results: EvalInstanceResult[]
  /** Total evaluation duration in ms */
  duration: number
}

/** Single instance evaluation result from harness */
export interface EvalInstanceResult {
  instance_id: string
  /** true = passed harness tests, false = failed */
  resolved: boolean
  /** Error message if evaluation failed for this instance */
  error?: string
}

/** Evaluation method preference */
export type EvalMethod = "python" | "docker"
```

- [ ] **Step 4: Run type check**

Run: `bun run types.ts` (or just verify TypeScript compiles)
Expected: No errors

- [ ] **Step 5: Commit**

```bash
git add types.ts
git commit -m "feat: add evaluation fields to types"
```

---

### Task 2: Create evaluate.ts Module

**Files:**
- Create: `evaluate.ts`

- [ ] **Step 1: Create evaluate.ts with imports and types**

```typescript
/**
 * SWE-bench Evaluation Harness Integration
 */

import path from "path"
import fs from "fs/promises"
import { spawn } from "bun"
import type { EvaluationOutput, EvalInstanceResult, EvalMethod, RunReport, InstanceResult } from "./types"
import { DATASETS } from "./types"

const EVAL_TIMEOUT = 30 * 60 * 1000 // 30 minutes per evaluation run
```

- [ ] **Step 2: Add checkPythonPackage function**

```typescript
/** Check if swe-bench Python package is available */
async function checkPythonPackage(): Promise<boolean> {
  try {
    const result = await spawn({
      cmd: ["python", "-c", "import swebench"],
      stdout: "pipe",
      stderr: "pipe",
    }).exited
    return result === 0
  } catch {
    return false
  }
}

/** Check if Docker is available */
async function checkDocker(): Promise<boolean> {
  try {
    const result = await spawn({
      cmd: ["docker", "--version"],
      stdout: "pipe",
      stderr: "pipe",
    }).exited
    return result === 0
  } catch {
    return false
  }
}
```

- [ ] **Step 3: Add runEvaluationPython function**

```typescript
/** Run evaluation using Python CLI */
async function runEvaluationPython(
  predictionsFile: string,
  dataset: string,
  runDir: string,
): Promise<EvaluationOutput> {
  const datasetInfo = DATASETS[dataset as keyof typeof DATASETS]
  const logDir = path.join(runDir, "eval_logs")
  await fs.mkdir(logDir, { recursive: true })

  const startTime = Date.now()
  
  const proc = spawn({
    cmd: [
      "python",
      "-m",
      "swebench.evaluate",
      "--predictions_file",
      predictionsFile,
      "--swe_bench_tasks",
      datasetInfo.name,
      "--log_dir",
      logDir,
      "--test_all",
    ],
    stdout: "pipe",
    stderr: "pipe",
    timeout: EVAL_TIMEOUT,
  })

  const stdout = await new Promise<string>((resolve) => {
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let output = ""
    const read = async () => {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        output += decoder.decode(value, { stream: true })
      }
      resolve(output)
    }
    read()
  })

  const stderr = await new Promise<string>((resolve) => {
    const reader = proc.stderr.getReader()
    const decoder = new TextDecoder()
    let output = ""
    const read = async () => {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        output += decoder.decode(value, { stream: true })
      }
      resolve(output)
    }
    read()
  })

  const exitCode = await proc.exited
  const duration = Date.now() - startTime
  const rawOutput = stdout + "\n" + stderr

  if (exitCode !== 0) {
    throw new Error(`Evaluation harness failed with exit code ${exitCode}: ${stderr}`)
  }

  const results = parseEvaluationOutput(stdout)
  return { rawOutput, results, duration }
}
```

- [ ] **Step 4: Add runEvaluationDocker function**

```typescript
/** Run evaluation using Docker container */
async function runEvaluationDocker(
  predictionsFile: string,
  dataset: string,
  runDir: string,
): Promise<EvaluationOutput> {
  const logDir = path.join(runDir, "eval_logs")
  await fs.mkdir(logDir, { recursive: true })

  const startTime = Date.now()

  const proc = spawn({
    cmd: [
      "docker",
      "run",
      "--rm",
      "-v",
      `${predictionsFile}:/predictions.jsonl`,
      "-v",
      `${logDir}:/eval_logs`,
      "sweagent/swe-bench:latest",
      "evaluate",
      "--predictions_file",
      "/predictions.jsonl",
      "--dataset",
      dataset,
    ],
    stdout: "pipe",
    stderr: "pipe",
    timeout: EVAL_TIMEOUT,
  })

  const stdout = await new Promise<string>((resolve) => {
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let output = ""
    const read = async () => {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        output += decoder.decode(value, { stream: true })
      }
      resolve(output)
    }
    read()
  })

  const stderr = await new Promise<string>((resolve) => {
    const reader = proc.stderr.getReader()
    const decoder = new TextDecoder()
    let output = ""
    const read = async () => {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        output += decoder.decode(value, { stream: true })
      }
      resolve(output)
    }
    read()
  })

  const exitCode = await proc.exited
  const duration = Date.now() - startTime
  const rawOutput = stdout + "\n" + stderr

  if (exitCode !== 0) {
    throw new Error(`Docker evaluation failed with exit code ${exitCode}: ${stderr}`)
  }

  const results = parseEvaluationOutput(stdout)
  return { rawOutput, results, duration }
}
```

- [ ] **Step 5: Add parseEvaluationOutput function**

```typescript
/** Parse harness JSON output into EvalInstanceResult array */
export function parseEvaluationOutput(rawOutput: string): EvalInstanceResult[] {
  // The harness outputs JSON array or JSON lines format
  // Look for JSON content in the output
  const jsonMatch = rawOutput.match(/\[[\s\S]*\]/)
  if (!jsonMatch) {
    // Try to find individual JSON objects
    const lines = rawOutput.split("\n")
    const results: EvalInstanceResult[] = []
    for (const line of lines) {
      try {
        const obj = JSON.parse(line.trim())
        if (obj.instance_id) {
          results.push({
            instance_id: obj.instance_id,
            resolved: obj.resolved === true,
            error: obj.error,
          })
        }
      } catch {
        // skip non-JSON lines
      }
    }
    return results
  }

  try {
    const parsed = JSON.parse(jsonMatch[0])
    return parsed.map((item: any) => ({
      instance_id: item.instance_id,
      resolved: item.resolved === true,
      error: item.error,
    }))
  } catch {
    return []
  }
}
```

- [ ] **Step 6: Add runEvaluation main function**

```typescript
/** Run evaluation harness on predictions file */
export async function runEvaluation(
  runDir: string,
  dataset: string,
  method: EvalMethod = "python",
): Promise<EvaluationOutput> {
  const predictionsFile = path.join(runDir, "predictions.jsonl")

  // Check predictions file exists
  try {
    const content = await fs.readFile(predictionsFile, "utf-8")
    if (content.trim().length === 0) {
      throw new Error("predictions.jsonl is empty, cannot evaluate")
    }
  } catch (e) {
    throw new Error(`No predictions found at ${predictionsFile}: ${e instanceof Error ? e.message : e}`)
  }

  // Determine evaluation method
  let evalMethod = method
  if (method === "python") {
    const hasPython = await checkPythonPackage()
    if (!hasPython) {
      const hasDocker = await checkDocker()
      if (hasDocker) {
        console.log("Python swe-bench not available, falling back to Docker")
        evalMethod = "docker"
      } else {
        throw new Error("Neither Python swe-bench nor Docker available for evaluation")
      }
    }
  }

  console.log(`Running evaluation using ${evalMethod}...`)
  
  const output = evalMethod === "python"
    ? await runEvaluationPython(predictionsFile, dataset, runDir)
    : await runEvaluationDocker(predictionsFile, dataset, runDir)

  // Save evaluation artifacts
  await fs.writeFile(path.join(runDir, "evaluation.log"), output.rawOutput)
  await fs.writeFile(
    path.join(runDir, "evaluation.json"),
    JSON.stringify(output, null, 2),
  )

  return output
}
```

- [ ] **Step 7: Add mergeEvaluationResults function**

```typescript
/** Merge evaluation results into existing report */
export function mergeEvaluationResults(
  report: RunReport,
  evalResults: EvalInstanceResult[],
): RunReport {
  const evaluated = evalResults.length
  const passed = evalResults.filter((r) => r.resolved).length
  const failed = evalResults.filter((r) => !r.resolved && !r.error).length
  const eval_error = evalResults.filter((r) => r.error).length
  const passRate = evaluated > 0 ? (passed / evaluated) * 100 : 0

  const mergedResults: InstanceResult[] = report.results.map((r) => {
    const evalMatch = evalResults.find((e) => e.instance_id === r.instance_id)
    if (!evalMatch) {
      return {
        ...r,
        eval_status: "error" as const,
        eval_error: "No matching evaluation result",
      }
    }
    if (evalMatch.error) {
      return {
        ...r,
        eval_status: "error" as const,
        eval_error: evalMatch.error,
      }
    }
    return {
      ...r,
      eval_status: evalMatch.resolved ? "passed" : ("failed" as const),
    }
  })

  return {
    ...report,
    stats: {
      ...report.stats,
      evaluated,
      passed,
      failed,
      eval_error,
      passRate,
    },
    results: mergedResults,
  }
}
```

- [ ] **Step 8: Run type check**

Run: Check that TypeScript compiles without errors

- [ ] **Step 9: Commit**

```bash
git add evaluate.ts
git commit -m "feat: add evaluation harness integration module"
```

---

### Task 3: Modify report.ts to Handle Evaluation

**Files:**
- Modify: `report.ts:17-46`

- [ ] **Step 1: Modify generateReport to accept evalResults and add eval stats**

Replace the `generateReport` function:

```typescript
interface ReportInput {
  runId: string
  model: string
  dataset: string
  agent?: string
  startTime: number
  endTime: number
  results: InstanceResult[]
  evalResults?: EvalInstanceResult[]
}

/** Generate run report */
export function generateReport(input: ReportInput): RunReport {
  const total = input.results.length
  const patched = input.results.filter((r) => r.status === "patched").length
  const empty_patch = input.results.filter((r) => r.status === "empty_patch").length
  const timeout = input.results.filter((r) => r.status === "timeout").length
  const error = input.results.filter((r) => r.status === "error").length

  const durations = input.results.map((r) => r.duration)
  const avgDuration = durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0

  // Compute evaluation stats if evalResults provided
  const evaluated = input.evalResults ? input.evalResults.length : 0
  const passed = input.evalResults ? input.evalResults.filter((r) => r.resolved).length : 0
  const failed = input.evalResults ? input.evalResults.filter((r) => !r.resolved && !r.error).length : 0
  const eval_error = input.evalResults ? input.evalResults.filter((r) => r.error).length : 0
  const passRate = evaluated > 0 ? (passed / evaluated) * 100 : 0

  // Merge eval_status into instance results
  const mergedResults: InstanceResult[] = input.results.map((r) => {
    const evalMatch = input.evalResults?.find((e) => e.instance_id === r.instance_id)
    if (!input.evalResults) {
      return { ...r, eval_status: "pending" as const }
    }
    if (!evalMatch) {
      return { ...r, eval_status: "error" as const, eval_error: "No matching evaluation result" }
    }
    if (evalMatch.error) {
      return { ...r, eval_status: "error" as const, eval_error: evalMatch.error }
    }
    return { ...r, eval_status: evalMatch.resolved ? ("passed" as const) : ("failed" as const) }
  })

  return {
    runId: input.runId,
    model: input.model,
    dataset: input.dataset,
    agent: input.agent,
    startTime: input.startTime,
    endTime: input.endTime,
    stats: {
      total,
      completed: patched + empty_patch + timeout + error,
      patched,
      empty_patch,
      timeout,
      error,
      avgDuration: Math.round(avgDuration),
      evaluated,
      passed,
      failed,
      eval_error,
      passRate,
    },
    results: mergedResults,
  }
}
```

- [ ] **Step 2: Add EvalInstanceResult import**

Add at top of file:

```typescript
import type { InstanceResult, RunReport, EvalInstanceResult } from "./types"
```

- [ ] **Step 3: Modify formatReportText to show evaluation section**

Add after the statistics section (after line 76):

```typescript
  // Evaluation results section if available
  if (report.stats.evaluated > 0) {
    lines.push("-".repeat(60))
    lines.push("Evaluation Results")
    lines.push("-".repeat(60))
    lines.push(`Evaluated:    ${report.stats.evaluated}`)
    lines.push(`Passed:       ${report.stats.passed} (${report.stats.passRate.toFixed(1)}%)`)
    lines.push(`Failed:       ${report.stats.failed}`)
    lines.push(`Eval Errors:  ${report.stats.eval_error}`)
    lines.push("")
  }
```

- [ ] **Step 4: Modify mergeReports to handle eval stats**

Replace the `mergeReports` function:

```typescript
/** Merge multiple reports (for aggregating multiple runs) */
export function mergeReports(reports: RunReport[]): RunReport {
  if (reports.length === 0) {
    throw new Error("No reports to merge")
  }

  const allResults = reports.flatMap((r) => r.results)
  const startTime = Math.min(...reports.map((r) => r.startTime))
  const endTime = Math.max(...reports.map((r) => r.endTime))

  return generateReport({
    runId: `merged-${reports.map((r) => r.runId).join("+")}`,
    model: reports[0].model,
    dataset: reports[0].dataset,
    agent: reports[0].agent,
    startTime,
    endTime,
    results: allResults,
    evalResults: undefined, // Merged reports lose evaluation context
  })
}
```

- [ ] **Step 5: Run type check**

Expected: No TypeScript errors

- [ ] **Step 6: Commit**

```bash
git add report.ts
git commit -m "feat: handle evaluation results in report generation"
```

---

### Task 4: Modify runner.ts to Add eval_status: "pending"

**Files:**
- Modify: `runner.ts:316-366`

- [ ] **Step 1: Add eval_status to worker return values**

Modify `worker.ts` first - add `eval_status: "pending"` to each return statement:

In `processInstance` function, modify each return statement to include `eval_status`:

Line 317-323:
```typescript
    if (result?.patch) {
      return {
        instance_id: instance.instance_id,
        status: "patched",
        patch: result.patch,
        duration: Date.now() - start,
        retries: retry,
        eval_status: "pending",
      }
    }
```

Line 337-342:
```typescript
      return {
        instance_id: instance.instance_id,
        status: "empty_patch",
        error: "No changes made",
        duration: Date.now() - start,
        retries: retry,
        eval_status: "pending",
      }
```

Line 348-354:
```typescript
      return {
        instance_id: instance.instance_id,
        status: "timeout",
        error,
        duration: Date.now() - start,
        retries: retry,
        eval_status: "pending",
      }
```

Line 359-365:
```typescript
  return {
    instance_id: instance.instance_id,
    status: "error",
    error: "Max retries exceeded",
    duration: Date.now() - start,
    retries: MAX_RETRIES,
    eval_status: "pending",
  }
```

- [ ] **Step 2: Run type check**

Expected: No TypeScript errors

- [ ] **Step 3: Commit**

```bash
git add worker.ts
git commit -m "feat: add eval_status pending to worker results"
```

---

### Task 5: Modify index.ts CLI for Evaluation Flags

**Files:**
- Modify: `index.ts:24-74`

- [ ] **Step 1: Add new CLI options**

Add to the parseArgs options object (after `agent` option):

```typescript
    evaluate: {
      type: "boolean",
      default: false,
    },
    evaluate_only: {
      type: "string",
    },
    eval_method: {
      type: "string",
      default: "python",
    },
```

- [ ] **Step 2: Add imports for evaluation module**

Add at top of file:

```typescript
import { runEvaluation, mergeEvaluationResults } from "./evaluate"
import { generateReport } from "./report"
import fs from "fs/promises"
import path from "path"
```

- [ ] **Step 3: Update RunConfig type**

Modify `types.ts` to add evaluation config fields:

```typescript
/** Run configuration */
export interface RunConfig {
  /** Dataset type */
  dataset: "lite" | "verified" | "full"
  /** Model identifier (provider/model) */
  model: string
  /** Concurrency level */
  concurrency: number
  /** Output directory */
  outputDir: string
  /** Timeout per instance (ms) */
  timeout: number
  /** Resume from previous run */
  resume?: string
  /** Limit number of instances */
  limit?: number
  /** Run specific instance IDs only */
  instances?: string[]
  /** Agent name */
  agent?: string
  /** Run evaluation after patch generation */
  evaluate?: boolean
  /** Run evaluation only on existing run directory */
  evaluateOnly?: string
  /** Evaluation method: python or docker */
  evalMethod?: EvalMethod
}
```

- [ ] **Step 4: Add evaluate_only and evaluate config fields**

In the config object creation (line 141-151), add:

```typescript
  const config: RunConfig = {
    dataset,
    model: values.model,
    concurrency: parseInt(values.concurrency || "3", 10),
    outputDir: values.output || "./swebench/results",
    timeout: parseInt(values.timeout || "600", 10) * 1000,
    resume: values.resume,
    limit: values.limit ? parseInt(values.limit, 10) : undefined,
    instances: values.instances ? values.instances.split(",").map((s) => s.trim()) : undefined,
    agent: values.agent || "build",
    evaluate: values.evaluate,
    evaluateOnly: values.evaluate_only,
    evalMethod: values.eval_method as EvalMethod,
  }
```

- [ ] **Step 5: Update showHelp with new options**

Add to the help output (after `-a, --agent`):

```typescript
  --evaluate                Run evaluation harness after patch generation
  --evaluate-only <dir>     Run evaluation only on existing run directory
  --eval-method <method>    Evaluation method: python (default) or docker
```

- [ ] **Step 6: Update main function for evaluation flow**

Replace the main function:

```typescript
async function main() {
  if (values.help) {
    showHelp()
    process.exit(0)
  }

  // Handle --evaluate-only mode
  if (values.evaluate_only) {
    const runDir = path.resolve(values.evaluate_only)
    const dataset = values.dataset as "lite" | "verified" | "full"
    const evalMethod = (values.eval_method || "python") as "python" | "docker"

    console.log(`\n=== Evaluation Only Mode ===`)
    console.log(`Run Directory: ${runDir}`)
    console.log(`Dataset: ${dataset}`)
    console.log(`Method: ${evalMethod}`)
    console.log()

    try {
      // Load existing report or create minimal one
      let report: RunReport
      const reportPath = path.join(runDir, "report.json")
      try {
        const content = await fs.readFile(reportPath, "utf-8")
        report = JSON.parse(content)
      } catch {
        // Create minimal report from predictions.jsonl
        const predictionsPath = path.join(runDir, "predictions.jsonl")
        const predictions = await fs.readFile(predictionsPath, "utf-8")
        const lines = predictions.trim().split("\n")
        const results: InstanceResult[] = lines.map((line) => {
          const pred = JSON.parse(line)
          return {
            instance_id: pred.instance_id,
            status: "patched",
            patch: pred.model_patch,
            duration: 0,
            retries: 0,
            eval_status: "pending",
          }
        })
        report = generateReport({
          runId: path.basename(runDir),
          model: values.model || "unknown",
          dataset,
          startTime: Date.now(),
          endTime: Date.now(),
          results,
        })
      }

      // Run evaluation
      const evalOutput = await runEvaluation(runDir, dataset, evalMethod)

      // Merge results
      const mergedReport = mergeEvaluationResults(report, evalOutput.results)
      await fs.writeFile(reportPath, JSON.stringify(mergedReport, null, 2))

      console.log("\n=== Evaluation Complete ===")
      console.log(`Evaluated: ${mergedReport.stats.evaluated}`)
      console.log(`Passed: ${mergedReport.stats.passed} (${mergedReport.stats.passRate.toFixed(1)}%)`)
      console.log(`Failed: ${mergedReport.stats.failed}`)
      console.log(`Errors: ${mergedReport.stats.eval_error}`)
      console.log(`\nUpdated report saved to: ${reportPath}`)
      process.exit(0)
    } catch (error) {
      console.error("\nEvaluation error:", error instanceof Error ? error.message : error)
      process.exit(1)
    }
    return
  }

  // Normal mode - require model
  if (!values.model) {
    console.error("Error: --model is required")
    console.error("Run with --help for usage information")
    process.exit(1)
  }

  const dataset = values.dataset as "lite" | "verified" | "full"
  if (!["lite", "verified", "full"].includes(dataset)) {
    console.error(`Error: Invalid dataset "${dataset}". Must be one of: lite, verified, full`)
    process.exit(1)
  }

  const config: RunConfig = {
    dataset,
    model: values.model,
    concurrency: parseInt(values.concurrency || "3", 10),
    outputDir: values.output || "./swebench/results",
    timeout: parseInt(values.timeout || "600", 10) * 1000,
    resume: values.resume,
    limit: values.limit ? parseInt(values.limit, 10) : undefined,
    instances: values.instances ? values.instances.split(",").map((s) => s.trim()) : undefined,
    agent: values.agent || "build",
    evaluate: values.evaluate,
    evalMethod: (values.eval_method || "python") as "python" | "docker",
  }

  // Validate concurrency
  if (config.concurrency < 1 || config.concurrency > 20) {
    console.error("Error: Concurrency must be between 1 and 20")
    process.exit(1)
  }

  // Validate timeout
  if (config.timeout < 60000) {
    console.error("Error: Timeout must be at least 60 seconds")
    process.exit(1)
  }

  try {
    await run(config)
    
    // Run evaluation if --evaluate flag was set
    if (config.evaluate) {
      console.log("\n=== Running Evaluation ===")
      const runId = config.resume ? path.basename(config.resume) : await findLatestRunId(config.outputDir)
      const runDir = path.join(config.outputDir, runId)
      
      const evalOutput = await runEvaluation(runDir, config.dataset, config.evalMethod || "python")
      
      // Load and merge report
      const reportPath = path.join(runDir, "report.json")
      const content = await fs.readFile(reportPath, "utf-8")
      const report = JSON.parse(content)
      const mergedReport = mergeEvaluationResults(report, evalOutput.results)
      await fs.writeFile(reportPath, JSON.stringify(mergedReport, null, 2))

      console.log("\n=== Evaluation Complete ===")
      console.log(`Evaluated: ${mergedReport.stats.evaluated}`)
      console.log(`Passed: ${mergedReport.stats.passed} (${mergedReport.stats.passRate.toFixed(1)}%)`)
      console.log(`Failed: ${mergedReport.stats.failed}`)
      console.log(`Errors: ${mergedReport.stats.eval_error}`)
    }
    
    process.exit(0)
  } catch (error) {
    console.error("\nFatal error:", error instanceof Error ? error.message : error)
    process.exit(1)
  }
}

async function findLatestRunId(outputDir: string): Promise<string> {
  const entries = await fs.readdir(outputDir)
  const dirs = entries.filter((e) => /^\d{4}-\d{2}-\d{2}-/.test(e))
  if (dirs.length === 0) {
    throw new Error("No run directories found")
  }
  return dirs.sort().pop()!
}
```

- [ ] **Step 7: Add missing imports**

Add `RunReport` and `InstanceResult` to imports:

```typescript
import type { RunConfig, EvalMethod, RunReport, InstanceResult } from "./types"
```

- [ ] **Step 8: Run type check**

Expected: No TypeScript errors

- [ ] **Step 9: Commit**

```bash
git add index.ts types.ts
git commit -m "feat: add evaluation CLI flags and flow"
```

---

### Task 6: Create Unit Tests for evaluate.ts

**Files:**
- Create: `evaluate.test.ts`

- [ ] **Step 1: Create test file with imports**

```typescript
/**
 * Unit tests for evaluate.ts
 */

import { describe, test, expect } from "bun:test"
import { parseEvaluationOutput, mergeEvaluationResults } from "./evaluate"
import type { RunReport, InstanceResult, EvalInstanceResult } from "./types"
```

- [ ] **Step 2: Add tests for parseEvaluationOutput**

```typescript
describe("parseEvaluationOutput", () => {
  test("parses JSON array output", () => {
    const rawOutput = `[
      {"instance_id": "test-1", "resolved": true},
      {"instance_id": "test-2", "resolved": false},
      {"instance_id": "test-3", "resolved": true, "error": "some error"}
    ]`
    const results = parseEvaluationOutput(rawOutput)
    expect(results.length).toBe(3)
    expect(results[0].instance_id).toBe("test-1")
    expect(results[0].resolved).toBe(true)
    expect(results[1].resolved).toBe(false)
    expect(results[2].resolved).toBe(true)
    expect(results[2].error).toBe("some error")
  })

  test("parses JSON lines output", () => {
    const rawOutput = `
{"instance_id": "test-1", "resolved": true}
{"instance_id": "test-2", "resolved": false}
some log line
{"instance_id": "test-3", "resolved": true}
    `
    const results = parseEvaluationOutput(rawOutput)
    expect(results.length).toBe(3)
    expect(results[0].resolved).toBe(true)
    expect(results[1].resolved).toBe(false)
    expect(results[2].resolved).toBe(true)
  })

  test("returns empty array for invalid output", () => {
    const rawOutput = "no json here"
    const results = parseEvaluationOutput(rawOutput)
    expect(results.length).toBe(0)
  })

  test("handles empty string", () => {
    const results = parseEvaluationOutput("")
    expect(results.length).toBe(0)
  })
})
```

- [ ] **Step 3: Add tests for mergeEvaluationResults**

```typescript
describe("mergeEvaluationResults", () => {
  const createMockReport = (results: InstanceResult[]): RunReport => ({
    runId: "test-run",
    model: "test-model",
    dataset: "lite",
    startTime: 1000,
    endTime: 2000,
    stats: {
      total: results.length,
      completed: results.length,
      patched: results.filter((r) => r.status === "patched").length,
      empty_patch: results.filter((r) => r.status === "empty_patch").length,
      timeout: results.filter((r) => r.status === "timeout").length,
      error: results.filter((r) => r.status === "error").length,
      avgDuration: 100,
      evaluated: 0,
      passed: 0,
      failed: 0,
      eval_error: 0,
      passRate: 0,
    },
    results,
  })

  test("merges evaluation results correctly", () => {
    const instanceResults: InstanceResult[] = [
      { instance_id: "test-1", status: "patched", duration: 100, retries: 0, eval_status: "pending" },
      { instance_id: "test-2", status: "patched", duration: 100, retries: 0, eval_status: "pending" },
      { instance_id: "test-3", status: "empty_patch", duration: 100, retries: 0, eval_status: "pending" },
    ]
    const report = createMockReport(instanceResults)

    const evalResults: EvalInstanceResult[] = [
      { instance_id: "test-1", resolved: true },
      { instance_id: "test-2", resolved: false },
      { instance_id: "test-3", resolved: true },
    ]

    const merged = mergeEvaluationResults(report, evalResults)

    expect(merged.stats.evaluated).toBe(3)
    expect(merged.stats.passed).toBe(2)
    expect(merged.stats.failed).toBe(1)
    expect(merged.stats.eval_error).toBe(0)
    expect(merged.stats.passRate).toBe(66.66666666666666)

    expect(merged.results[0].eval_status).toBe("passed")
    expect(merged.results[1].eval_status).toBe("failed")
    expect(merged.results[2].eval_status).toBe("passed")
  })

  test("marks unmatched instances as error", () => {
    const instanceResults: InstanceResult[] = [
      { instance_id: "test-1", status: "patched", duration: 100, retries: 0, eval_status: "pending" },
      { instance_id: "test-2", status: "patched", duration: 100, retries: 0, eval_status: "pending" },
    ]
    const report = createMockReport(instanceResults)

    const evalResults: EvalInstanceResult[] = [
      { instance_id: "test-1", resolved: true },
    ]

    const merged = mergeEvaluationResults(report, evalResults)

    expect(merged.stats.eval_error).toBe(1)
    expect(merged.results[0].eval_status).toBe("passed")
    expect(merged.results[1].eval_status).toBe("error")
    expect(merged.results[1].eval_error).toBe("No matching evaluation result")
  })

  test("handles evaluation errors", () => {
    const instanceResults: InstanceResult[] = [
      { instance_id: "test-1", status: "patched", duration: 100, retries: 0, eval_status: "pending" },
    ]
    const report = createMockReport(instanceResults)

    const evalResults: EvalInstanceResult[] = [
      { instance_id: "test-1", resolved: false, error: "Harness failed" },
    ]

    const merged = mergeEvaluationResults(report, evalResults)

    expect(merged.stats.eval_error).toBe(1)
    expect(merged.results[0].eval_status).toBe("error")
    expect(merged.results[0].eval_error).toBe("Harness failed")
  })

  test("preserves runner status and other fields", () => {
    const instanceResults: InstanceResult[] = [
      { instance_id: "test-1", status: "timeout", error: "Worker timeout", duration: 60000, retries: 2, eval_status: "pending" },
    ]
    const report = createMockReport(instanceResults)

    const evalResults: EvalInstanceResult[] = [
      { instance_id: "test-1", resolved: true },
    ]

    const merged = mergeEvaluationResults(report, evalResults)

    expect(merged.results[0].status).toBe("timeout")
    expect(merged.results[0].error).toBe("Worker timeout")
    expect(merged.results[0].duration).toBe(60000)
    expect(merged.results[0].retries).toBe(2)
  })
})
```

- [ ] **Step 4: Run tests**

Run: `bun test evaluate.test.ts`
Expected: All tests pass

- [ ] **Step 5: Commit**

```bash
git add evaluate.test.ts
git commit -m "test: add unit tests for evaluate module"
```

---

### Task 7: Manual Verification

- [ ] **Step 1: Test --evaluate flag is opt-in**

Run: `bun swebench/index.ts --help`
Expected: Help output shows --evaluate flag

Run: `bun swebench/index.ts --model test/model --limit 1` (without --evaluate)
Expected: Runner executes, report.json has eval_status: "pending"

- [ ] **Step 2: Test --evaluate-only requires valid directory**

Run: `bun swebench/index.ts --evaluate-only ./nonexistent`
Expected: Error about predictions not found

- [ ] **Step 3: Verify report serialization**

Check that report.json with eval fields can be parsed and displayed correctly.

- [ ] **Step 4: Final commit if any fixes needed**

```bash
git add -A
git commit -m "fix: any remaining issues from manual verification"
```