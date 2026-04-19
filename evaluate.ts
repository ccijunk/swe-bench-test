/**
 * SWE-bench Evaluation Harness Integration
 */

import path from "path"
import fs from "fs/promises"
import { spawn } from "bun"
import type { EvaluationOutput, EvalInstanceResult, EvalMethod, RunReport, InstanceResult } from "./types"
import { DATASETS } from "./types"

const EVAL_TIMEOUT = 30 * 60 * 1000 // 30 minutes per evaluation run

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

/** Check if swebench-test Docker image exists */
async function checkDockerImage(): Promise<boolean> {
  try {
    const proc = spawn({
      cmd: ["docker", "image", "inspect", "swebench-test:latest"],
      stdout: "pipe",
      stderr: "pipe",
    })
    const exitCode = await proc.exited
    return exitCode === 0
  } catch {
    return false
  }
}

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

/** Run evaluation using Docker container */
async function runEvaluationDocker(
  predictionsFile: string,
  dataset: string,
  runDir: string,
): Promise<EvaluationOutput> {
  const datasetInfo = DATASETS[dataset as keyof typeof DATASETS]
  const logDir = path.join(runDir, "eval_logs")
  await fs.mkdir(logDir, { recursive: true })

  const startTime = Date.now()

  // Use local Docker image (built from Dockerfile in this project)
  // Run swebench Python evaluation inside container
  const proc = spawn({
    cmd: [
      "docker",
      "run",
      "--rm",
      "-v",
      `${path.dirname(predictionsFile)}:/data`,
      "-v",
      `${logDir}:/eval_logs`,
      "--entrypoint",
      "python3",
      "swebench-test:latest",
      "-m",
      "swebench.evaluate",
      "--predictions_file",
      `/data/${path.basename(predictionsFile)}`,
      "--swe_bench_tasks",
      datasetInfo.name,
      "--log_dir",
      "/eval_logs",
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
    throw new Error(`Docker evaluation failed with exit code ${exitCode}: ${stderr}`)
  }

  const results = parseEvaluationOutput(stdout)
  return { rawOutput, results, duration }
}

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
      const hasImage = await checkDockerImage()
      if (hasImage) {
        console.log("Python swe-bench not available, falling back to Docker")
        evalMethod = "docker"
      } else {
        throw new Error("Python swe-bench not installed. Install with: pip install swebench\nOr build Docker image with: docker build -t swebench-test .")
      }
    }
  } else if (method === "docker") {
    const hasImage = await checkDockerImage()
    if (!hasImage) {
      throw new Error("Docker image 'swebench-test:latest' not found. Build it with: docker build -t swebench-test .")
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

/** Merge evaluation results into existing report */
export function mergeEvaluationResults(
  report: RunReport,
  evalResults: EvalInstanceResult[],
): RunReport {
  const evaluated = evalResults.length
  const passed = evalResults.filter((r) => r.resolved).length
  const failed = evalResults.filter((r) => !r.resolved && !r.error).length
  const evalError = evalResults.filter((r) => r.error).length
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
      evalError,
      passRate,
    },
    results: mergedResults,
  }
}