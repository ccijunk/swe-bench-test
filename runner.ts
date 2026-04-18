/**
 * SWE-bench Runner - Parallel Task Scheduler
 */

import path from "path"
import fs from "fs/promises"
import type { SWEInstance, RunConfig, InstanceResult, Checkpoint, Prediction } from "./types"
import { loadDataset, filterCompleted } from "./dataset"
import { processInstance } from "./worker"
import { generateReport } from "./report"

const BASE_PORT = 14096

/** Generate unique run ID */
function generateRunId(): string {
  const date = new Date().toISOString().slice(0, 10)
  const rand = Math.random().toString(36).slice(2, 8)
  return `${date}-${rand}`
}

/** Save checkpoint */
async function saveCheckpoint(outputDir: string, checkpoint: Checkpoint): Promise<void> {
  const checkpointPath = path.join(outputDir, "checkpoint.json")
  await fs.writeFile(checkpointPath, JSON.stringify(checkpoint, null, 2))
}

/** Load checkpoint */
async function loadCheckpoint(outputDir: string): Promise<Checkpoint | null> {
  const checkpointPath = path.join(outputDir, "checkpoint.json")
  try {
    const content = await fs.readFile(checkpointPath, "utf-8")
    return JSON.parse(content)
  } catch {
    return null
  }
}

/** Append prediction to JSONL file */
async function appendPrediction(outputDir: string, prediction: Prediction): Promise<void> {
  const predictionsPath = path.join(outputDir, "predictions.jsonl")
  await fs.appendFile(predictionsPath, JSON.stringify(prediction) + "\n")
}

/** Append log */
async function appendLog(outputDir: string, instanceId: string, content: string): Promise<void> {
  const logsDir = path.join(outputDir, "logs")
  await fs.mkdir(logsDir, { recursive: true })
  const logPath = path.join(logsDir, `${instanceId.replace(/[/\\:]/g, "_")}.log`)
  await fs.writeFile(logPath, content)
}

/** Format duration */
function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)

  if (hours > 0) return `${hours}h ${minutes % 60}m ${seconds % 60}s`
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`
  return `${seconds}s`
}

function normalize(result: InstanceResult): InstanceResult {
  if (result.runner_status) return result

  const legacy = result as InstanceResult & { status?: string }
  const runner = legacy.status === "success" ? "patched" : legacy.status === "timeout" ? "timeout" : "error"
  return {
    instance_id: legacy.instance_id,
    runner_status: runner,
    eval_status: legacy.eval_status || "pending",
    patch: legacy.patch,
    error: legacy.error,
    eval_error: legacy.eval_error,
    duration: legacy.duration,
    retries: legacy.retries,
  }
}

/** Show progress */
function showProgress(
  completed: number,
  total: number,
  patched: number,
  emptyPatch: number,
  timeout: number,
  error: number,
  startTime: number,
): void {
  const elapsed = Date.now() - startTime
  const rate = completed / (elapsed / 1000 / 60) // per minute
  const remaining = total - completed
  const eta = remaining > 0 && rate > 0 ? remaining / rate : 0

  const percent = ((completed / total) * 100).toFixed(1)
  const patchedRate = completed > 0 ? ((patched / completed) * 100).toFixed(1) : "0.0"

  process.stdout.write(
    `\r[${completed}/${total}] ${percent}% | ` +
      `Patched: ${patched} (${patchedRate}%) | Empty: ${emptyPatch} | Timeout: ${timeout} | Error: ${error} | ` +
      `Elapsed: ${formatDuration(elapsed)} | ETA: ${formatDuration(eta * 60 * 1000)}   `,
  )
}


/** Run SWE-bench evaluation */
export async function run(config: RunConfig): Promise<string> {
  const runId = generateRunId()
  const outputDir = path.resolve(config.outputDir, runId)
  await fs.mkdir(outputDir, { recursive: true })

  console.log(`\n=== SWE-bench Runner ===`)
  console.log(`Run ID: ${runId}`)
  console.log(`Output: ${outputDir}`)
  console.log(`Model: ${config.model}`)
  console.log(`Dataset: ${config.dataset}`)
  console.log(`Concurrency: ${config.concurrency}`)
  console.log(`Timeout: ${config.timeout / 1000}s per instance`)
  console.log()

  // Load dataset
  console.log("Loading dataset...")
  let instances = await loadDataset(config)

  // Check for resume
  let checkpoint: Checkpoint | null = null
  if (config.resume) {
    const resumeDir = path.resolve(config.resume)
    checkpoint = await loadCheckpoint(resumeDir)
    if (checkpoint) {
      console.log(`Resuming from checkpoint with ${checkpoint.completed.length} completed instances`)
      instances = filterCompleted(instances, checkpoint.completed)
      // Copy existing results
      const srcPredictions = path.join(resumeDir, "predictions.jsonl")
      const dstPredictions = path.join(outputDir, "predictions.jsonl")
      try {
        await fs.copyFile(srcPredictions, dstPredictions)
      } catch {
        // ignore
      }
    }
  }

  if (instances.length === 0) {
    console.log("No instances to process!")
    const report = generateReport({
      runId,
      model: config.model,
      dataset: config.dataset,
      agent: config.agent,
      startTime: Date.now(),
      endTime: Date.now(),
      results: [],
    })
    await fs.writeFile(path.join(outputDir, "report.json"), JSON.stringify(report, null, 2))
    return outputDir
  }

  console.log(`Processing ${instances.length} instances...\n`)

  const startTime = Date.now()
  const results: InstanceResult[] = (checkpoint?.results || []).map(normalize)
  const completed = new Set(checkpoint?.completed || [])
  let patched = results.filter((r) => r.runner_status === "patched").length
  let emptyPatch = results.filter((r) => r.runner_status === "empty_patch").length
  let timeout = results.filter((r) => r.runner_status === "timeout").length
  let error = results.filter((r) => r.runner_status === "error").length

  // Allocate ports: each worker uses independent port
  const portPool = Array.from({ length: config.concurrency }, (_, i) => BASE_PORT + i)

  // Process single instance
  const processOne = async (instance: SWEInstance, idx: number): Promise<InstanceResult> => {
    const port = portPool[idx % portPool.length]
    const result = await processInstance(instance, config, port)

    results.push(result)
    completed.add(instance.instance_id)

    if (result.runner_status === "patched") {
      patched++
      await appendPrediction(outputDir, {
        instance_id: instance.instance_id,
        model_name_or_path: config.model,
        model_patch: result.patch || "",
      })
    } else if (result.runner_status === "empty_patch") {
      emptyPatch++
      await appendLog(outputDir, instance.instance_id, `Status: ${result.runner_status}\nError: ${result.error || "Unknown"}`)
    } else if (result.runner_status === "timeout") {
      timeout++
      await appendLog(outputDir, instance.instance_id, `Status: ${result.runner_status}\nError: ${result.error || "Unknown"}`)
    } else {
      error++
      await appendLog(outputDir, instance.instance_id, `Status: ${result.runner_status}\nError: ${result.error || "Unknown"}`)
    }

    await saveCheckpoint(outputDir, {
      runId,
      config,
      completed: Array.from(completed),
      results,
      startTime,
    })

    showProgress(
      completed.size,
      instances.length + (checkpoint?.completed.length || 0),
      patched,
      emptyPatch,
      timeout,
      error,
      startTime,
    )
    return result
  }

  // Concurrency control: use Promise pool
  const executing = new Set<Promise<InstanceResult>>()

  for (let i = 0; i < instances.length; i++) {
    const instance = instances[i]
    const promise = processOne(instance, i).finally(() => executing.delete(promise))
    executing.add(promise)

    if (executing.size >= config.concurrency) {
      await Promise.race(executing)
    }
  }

  await Promise.all(executing)

  console.log("\n\nGenerating report...")

  // Generate report
  const report = generateReport({
    runId,
    model: config.model,
    dataset: config.dataset,
    agent: config.agent,
    startTime,
    endTime: Date.now(),
    results,
  })

  const reportPath = path.join(outputDir, "report.json")
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2))

  console.log("\n=== Run Complete ===")
  console.log(`Patched: ${report.overview.patched}`)
  console.log(`Empty patch: ${report.overview.empty_patch}`)
  console.log(`Timeout: ${report.overview.timeout}`)
  console.log(`Error: ${report.overview.error}`)
  console.log(`\nResults saved to: ${outputDir}`)
  console.log(`  - predictions.jsonl (for SWE-bench evaluation)`)
  console.log(`  - report.json`)
  console.log(`  - logs/`)

  return outputDir
}
