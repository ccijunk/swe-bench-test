import { parseArgs } from "util"
import path from "path"
import fs from "fs/promises"
import { run } from "./runner"
import { runEvaluation, mergeEvaluationResults } from "./evaluate"
import { generateReport } from "./report"
import type { RunConfig, EvalMethod, RunReport, InstanceResult } from "./types"

export const CLI_OPTIONS = {
  dataset: {
    type: "string",
    short: "d",
    default: "lite",
  },
  model: {
    type: "string",
    short: "m",
  },
  concurrency: {
    type: "string",
    short: "c",
    default: "3",
  },
  output: {
    type: "string",
    short: "o",
    default: "./swebench/results",
  },
  timeout: {
    type: "string",
    short: "t",
    default: "600",
  },
  resume: {
    type: "string",
    short: "r",
  },
  limit: {
    type: "string",
    short: "l",
  },
  instances: {
    type: "string",
    short: "i",
  },
  agent: {
    type: "string",
    short: "a",
    default: "build",
  },
  evaluate: {
    type: "boolean",
    default: false,
  },
  "evaluate-only": {
    type: "string",
  },
  "eval-method": {
    type: "string",
    default: "python",
  },
  help: {
    type: "boolean",
    short: "h",
  },
} as const

export function parseCliArgs(argv: string[]) {
  return parseArgs({ args: argv, options: CLI_OPTIONS, allowPositionals: true })
}

export function showHelp() {
  console.log(`
SWE-bench Evaluation Tool for opencode

Usage:
  bun run packages/opencode/script/swebench --model <provider/model> [options]

Options:
  -m, --model <model>       Model to use (required), format: provider/model
                            Examples: anthropic/claude-sonnet-4-20250514, openai/gpt-4o
  -d, --dataset <dataset>   Dataset to use: lite, verified, full (default: lite)
  -c, --concurrency <n>     Number of parallel workers (default: 3)
  -o, --output <dir>        Output directory (default: ./swebench-results)
  -t, --timeout <seconds>   Timeout per instance in seconds (default: 600)
  -r, --resume <dir>        Resume from a previous run directory
  -l, --limit <n>           Limit number of instances to process
  -i, --instances <ids>     Only run specific instance IDs (comma-separated)
  -a, --agent <agent>       Agent to use (default: build)
  --evaluate                Run evaluation harness after patch generation
  --evaluate-only <dir>     Run evaluation only on existing run directory
  --eval-method <method>    Evaluation method: python (default) or docker
  -h, --help                Show this help message

Examples:
  # Basic usage with Claude
  bun run packages/opencode/script/swebench --model anthropic/claude-sonnet-4-20250514

  # Run with higher concurrency and custom output
  bun run packages/opencode/script/swebench \\
    --model anthropic/claude-sonnet-4-20250514 \\
    --concurrency 5 \\
    --output ./my-results

  # Test with only 10 instances
  bun run packages/opencode/script/swebench \\
    --model anthropic/claude-sonnet-4-20250514 \\
    --limit 10

  # Resume a previous run
  bun run packages/opencode/script/swebench \\
    --model anthropic/claude-sonnet-4-20250514 \\
    --resume ./swebench-results/2026-01-26-abc123

  # Run specific instances
  bun run packages/opencode/script/swebench \\
    --model anthropic/claude-sonnet-4-20250514 \\
    --instances "astropy__astropy-12907,django__django-11039"
`)
}

async function findLatestRunId(outputDir: string): Promise<string> {
  try {
    const entries = await fs.readdir(outputDir)
    const dirs = entries.filter((e) => /^\d{4}-\d{2}-\d{2}-/.test(e))
    if (dirs.length === 0) {
      throw new Error(`No run directories found in ${outputDir}. Expected directories matching YYYY-MM-DD-* pattern`)
    }
    return dirs.sort().pop()!
  } catch (e) {
    throw new Error(`Failed to find run directory in ${outputDir}: ${e instanceof Error ? e.message : e}`)
  }
}

export async function main(values: Record<string, any>, positionals: string[]): Promise<void> {
  if (values.help) {
    showHelp()
    process.exit(0)
  }

  if (values["evaluate-only"]) {
    const runDir = path.resolve(values["evaluate-only"])
    const dataset = (values.dataset || "lite") as "lite" | "verified" | "full"
    if (!["lite", "verified", "full"].includes(dataset)) {
      console.error(`Error: Invalid dataset "${dataset}". Must be one of: lite, verified, full`)
      process.exit(1)
    }
    const evalMethod = (values["eval-method"] ?? "python") as "python" | "docker"
    if (evalMethod !== "python" && evalMethod !== "docker") {
      console.error(`Error: Invalid eval-method "${evalMethod}". Must be python or docker`)
      process.exit(1)
    }

    console.log(`\n=== Evaluation Only Mode ===`)
    console.log(`Run Directory: ${runDir}`)
    console.log(`Dataset: ${dataset}`)
    console.log(`Method: ${evalMethod}`)
    console.log()

    try {
      let report: RunReport
      const reportPath = path.join(runDir, "report.json")
      try {
        const content = await fs.readFile(reportPath, "utf-8")
        report = JSON.parse(content)
      } catch {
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

      const evalOutput = await runEvaluation(runDir, dataset, evalMethod)

      const mergedReport = mergeEvaluationResults(report, evalOutput.results)
      await fs.writeFile(reportPath, JSON.stringify(mergedReport, null, 2))

      console.log("\n=== Evaluation Complete ===")
      console.log(`Evaluated: ${mergedReport.stats.evaluated}`)
      console.log(`Passed: ${mergedReport.stats.passed} (${mergedReport.stats.passRate?.toFixed(1)}%)`)
      console.log(`Failed: ${mergedReport.stats.failed}`)
      console.log(`Errors: ${mergedReport.stats.evalError}`)
      console.log(`\nUpdated report saved to: ${reportPath}`)
      process.exit(0)
    } catch (error) {
      console.error("\nEvaluation error:", error instanceof Error ? error.message : error)
      process.exit(1)
    }
  }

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

  const evalMethodValue = values["eval-method"] ?? "python"
  if (evalMethodValue !== "python" && evalMethodValue !== "docker") {
    console.error(`Error: Invalid eval-method "${evalMethodValue}". Must be python or docker`)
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
    evalMethod: evalMethodValue as EvalMethod,
  }

  if (config.concurrency < 1 || config.concurrency > 20) {
    console.error("Error: Concurrency must be between 1 and 20")
    process.exit(1)
  }

  if (config.timeout < 60000) {
    console.error("Error: Timeout must be at least 60 seconds")
    process.exit(1)
  }

  try {
    await run(config)
    
    if (config.evaluate) {
      console.log("\n=== Running Evaluation ===")
      const runId = config.resume ? path.basename(config.resume) : await findLatestRunId(config.outputDir)
      const runDir = path.join(config.outputDir, runId)
      
      const evalOutput = await runEvaluation(runDir, config.dataset, config.evalMethod || "python")
      
      const reportPath = path.join(runDir, "report.json")
      const content = await fs.readFile(reportPath, "utf-8")
      const report = JSON.parse(content)
      const mergedReport = mergeEvaluationResults(report, evalOutput.results)
      await fs.writeFile(reportPath, JSON.stringify(mergedReport, null, 2))

      console.log("\n=== Evaluation Complete ===")
      console.log(`Evaluated: ${mergedReport.stats.evaluated}`)
      console.log(`Passed: ${mergedReport.stats.passed} (${mergedReport.stats.passRate?.toFixed(1)}%)`)
      console.log(`Failed: ${mergedReport.stats.failed}`)
      console.log(`Errors: ${mergedReport.stats.evalError}`)
    }
    
    process.exit(0)
  } catch (error) {
    console.error("\nFatal error:", error instanceof Error ? error.message : error)
    process.exit(1)
  }
}

if (import.meta.main) {
  const { values, positionals } = parseCliArgs(Bun.argv.slice(2))
  main(values, positionals)
}
