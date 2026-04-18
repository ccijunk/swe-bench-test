/**
 * SWE-bench Evaluation Runner
 */

import path from "path"
import fs from "fs/promises"
import { spawn } from "bun"
import type { RunReport } from "./types"
import { DATASETS } from "./types"
import { mergeEvaluation, mapEvaluationRecord, type EvaluationRecord } from "./report"

interface EvaluateInput {
  runDir: string
  report: RunReport
  maxWorkers: number
}

/** Run official SWE-bench evaluation and merge the results into report.json */
export async function evaluateRun(input: EvaluateInput): Promise<RunReport> {
  const evalDir = path.join(input.runDir, "evaluation")
  await fs.rm(evalDir, { recursive: true, force: true })
  await fs.mkdir(evalDir, { recursive: true })

  const predictionsPath = path.join(input.runDir, "predictions.jsonl")
  const predictions = await fs.readFile(predictionsPath, "utf8").catch(() => "")
  if (!predictions.trim()) {
    throw new Error(`predictions.jsonl is missing or empty in ${input.runDir}`)
  }

  const dataset = DATASETS[input.report.dataset as keyof typeof DATASETS]
  if (!dataset) {
    throw new Error(`Unsupported dataset for evaluation: ${input.report.dataset}`)
  }

  const command = buildEvaluationCommand({
    dataset: dataset.name,
    predictionsPath,
    runId: input.report.runId,
    maxWorkers: input.maxWorkers,
  })

  const proc = spawn({
    cmd: command,
    cwd: evalDir,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  })

  const [stdout, stderr, exit] = await Promise.all([read(proc.stdout), read(proc.stderr), proc.exited])
  const log = [
    `Command: ${command.join(" ")}`,
    `Exit code: ${exit}`,
    "",
    "--- stdout ---",
    stdout.trim(),
    "",
    "--- stderr ---",
    stderr.trim(),
    "",
  ].join("\n")

  await fs.writeFile(path.join(evalDir, "evaluation.log"), log)

  if (exit !== 0) {
    throw new Error(`SWE-bench evaluation failed with exit code ${exit}`)
  }

  const records = await loadEvaluationRecords(evalDir, input.report.runId)
  if (records.length === 0) {
    throw new Error("SWE-bench evaluation finished but no instance results were found")
  }

  const report = mergeEvaluation({ report: input.report, records, endTime: Date.now() })
  await fs.writeFile(path.join(input.runDir, "report.json"), JSON.stringify(report, null, 2))
  return report
}

export function buildEvaluationCommand(input: {
  dataset: string
  predictionsPath: string
  runId: string
  maxWorkers: number
}): string[] {
  return [
    "python",
    "-m",
    "swebench.harness.run_evaluation",
    "--dataset_name",
    input.dataset,
    "--predictions_path",
    input.predictionsPath,
    "--max_workers",
    `${input.maxWorkers}`,
    "--run_id",
    input.runId,
  ]
}

export async function loadEvaluationRecords(evalDir: string, runId: string): Promise<EvaluationRecord[]> {
  const files = await findReports(evalDir)
  const records: EvaluationRecord[] = []

  for (const file of files) {
    const text = await fs.readFile(file, "utf8").catch(() => "")
    if (!text.trim()) continue

    const data = JSON.parse(text) as Record<string, unknown>
    if ("instance_id" in data) {
      records.push(data as unknown as EvaluationRecord)
      continue
    }

    for (const [instance_id, value] of Object.entries(data)) {
      if (!value || typeof value !== "object") continue
      records.push({ instance_id, ...(value as Omit<EvaluationRecord, "instance_id">) })
    }
  }

  return records
    .sort((a, b) => a.instance_id.localeCompare(b.instance_id))
    .map((record) => ({
    ...record,
    ...mapEvaluationRecord(record),
    }))
}

async function read(stream?: ReadableStream<Uint8Array>): Promise<string> {
  if (!stream) return ""

  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let output = ""

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    output += decoder.decode(value, { stream: true })
  }

  output += decoder.decode()
  return output
}

async function findReports(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  const files: string[] = []

  for (const entry of entries) {
    const file = path.join(root, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await findReports(file)))
      continue
    }

    if (entry.isFile() && entry.name === "report.json") {
      files.push(file)
    }
  }

  return files
}
