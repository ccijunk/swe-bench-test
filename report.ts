/**
 * SWE-bench Report Generator
 */

import type { EvalStatus, InstanceResult, RunReport, RunnerStatus } from "./types"

interface ReportInput {
  runId: string
  model: string
  dataset: string
  agent?: string
  startTime: number
  endTime: number
  results: InstanceResult[]
}

export interface EvaluationRecord {
  instance_id: string
  status?: string
  resolved?: boolean
  error?: string
  eval_error?: string
  passed?: boolean
  failed?: boolean
  patch_is_None?: boolean
  patch_exists?: boolean
  patch_successfully_applied?: boolean
}

interface MergeInput {
  report: RunReport
  records: EvaluationRecord[]
  endTime?: number
}

/** Generate run report */
export function generateReport(input: ReportInput): RunReport {
  const instances = input.results.map(normalizeInstance)
  const overview = summarize(instances)

  return {
    runId: input.runId,
    model: input.model,
    dataset: input.dataset,
    agent: input.agent,
    startTime: input.startTime,
    endTime: input.endTime,
    overview,
    instances,
  }
}

/** Merge evaluation records into a report */
export function mergeEvaluation(input: MergeInput): RunReport {
  const records = new Map(input.records.map((record) => [record.instance_id, record]))
  const instances = input.report.instances.map((instance) => {
    const record = records.get(instance.instance_id)
    if (!record) {
      return {
        ...instance,
        eval_status: "error" as EvalStatus,
        eval_error: "Missing evaluation result",
      }
    }

    const mapped = mapEvaluationRecord(record)
    return {
      ...instance,
      eval_status: mapped.status,
      eval_error: mapped.error,
    }
  })

  return {
    ...input.report,
    endTime: input.endTime ?? Date.now(),
    overview: summarize(instances),
    instances,
  }
}

/** Normalize legacy runner output into the current report shape */
export function normalizeInstance(input: InstanceResult): InstanceResult {
  if (input.runner_status) {
    return {
      ...input,
      eval_status: input.eval_status || "pending",
    }
  }

  const legacy = input as InstanceResult & { status?: string }
  const runner = normalizeRunner(legacy.status)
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

/** Format report as human-readable text */
export function formatReportText(report: RunReport): string {
  const lines: string[] = []

  lines.push("=" .repeat(60))
  lines.push("SWE-bench Evaluation Report")
  lines.push("=" .repeat(60))
  lines.push("")
  lines.push(`Run ID:     ${report.runId}`)
  lines.push(`Model:      ${report.model}`)
  lines.push(`Dataset:    ${report.dataset}`)
  if (report.agent) {
    lines.push(`Agent:      ${report.agent}`)
  }
  lines.push(`Start Time: ${new Date(report.startTime).toISOString()}`)
  lines.push(`End Time:   ${new Date(report.endTime).toISOString()}`)
  lines.push(`Duration:   ${formatDuration(report.endTime - report.startTime)}`)
  lines.push("")
  lines.push("-".repeat(60))
  lines.push("Overview")
  lines.push("-".repeat(60))
  lines.push(`Patched:            ${report.overview.patched}`)
  lines.push(`Empty Patch:        ${report.overview.empty_patch}`)
  lines.push(`Timeout:            ${report.overview.timeout}`)
  lines.push(`Error:              ${report.overview.error}`)
  lines.push(`Evaluated:          ${report.overview.evaluated}`)
  lines.push(`Passed:             ${report.overview.passed}`)
  lines.push(`Failed:             ${report.overview.failed}`)
  lines.push(`Eval Error:         ${report.overview.eval_error}`)
  lines.push(`Pass Rate:          ${report.overview.passRate.toFixed(1)}%`)
  lines.push("")

  const failures = report.instances.filter((r) => r.runner_status !== "patched" || r.eval_status !== "passed")
  if (failures.length > 0) {
    lines.push("-".repeat(60))
    lines.push("Instances")
    lines.push("-".repeat(60))
    for (const f of failures.slice(0, 20)) {
      lines.push(
        `  ${f.instance_id}: ${f.runner_status}/${f.eval_status}${f.error ? ` - ${f.error.slice(0, 50)}` : ""}${f.eval_error ? ` - ${f.eval_error.slice(0, 50)}` : ""}`,
      )
    }
    if (failures.length > 20) {
      lines.push(`  ... and ${failures.length - 20} more`)
    }
  }

  lines.push("")
  lines.push("=" .repeat(60))

  return lines.join("\n")
}

function summarize(instances: InstanceResult[]) {
  const patched = instances.filter((r) => r.runner_status === "patched").length
  const empty_patch = instances.filter((r) => r.runner_status === "empty_patch").length
  const timeout = instances.filter((r) => r.runner_status === "timeout").length
  const error = instances.filter((r) => r.runner_status === "error").length
  const evaluated = instances.filter((r) => r.eval_status !== "pending").length
  const passed = instances.filter((r) => r.eval_status === "passed").length
  const failed = instances.filter((r) => r.eval_status === "failed").length
  const eval_error = instances.filter((r) => r.eval_status === "error").length
  const passRate = evaluated > 0 ? (passed / evaluated) * 100 : 0

  return {
    patched,
    empty_patch,
    timeout,
    error,
    evaluated,
    passed,
    failed,
    eval_error,
    passRate: Math.round(passRate * 10) / 10,
  }
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)

  if (hours > 0) return `${hours}h ${minutes % 60}m ${seconds % 60}s`
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`
  return `${seconds}s`
}

function normalizeRunner(status?: string): RunnerStatus {
  if (status === "patched" || status === "empty_patch" || status === "timeout" || status === "error") {
    return status
  }
  if (status === "success") {
    return "patched"
  }
  return "error"
}

export function mapEvaluationRecord(record: EvaluationRecord): { status: EvalStatus; error?: string } {
  if (record.error) {
    return { status: "error", error: record.error }
  }

  if (record.eval_error) {
    return { status: "error", error: record.eval_error }
  }

  if (record.resolved === true || record.passed === true) {
    return { status: "passed" }
  }

  if (record.patch_is_None === true || record.patch_exists === false || record.patch_successfully_applied === false) {
    return { status: "error", error: "Evaluation did not produce a usable patch" }
  }

  if (record.resolved === false || record.failed === true) {
    return { status: "failed" }
  }

  const value = `${record.status || ""}`.toLowerCase()
  if (value.includes("pass") || value.includes("resolve")) {
    return { status: "passed" }
  }

  if (value.includes("fail")) {
    return { status: "failed" }
  }

  if (value.includes("error") || value.includes("exception")) {
    return { status: "error", error: record.status }
  }

  return { status: "error", error: "Unrecognized evaluation result" }
}

/** Merge multiple reports (for aggregating multiple runs) */
export function mergeReports(reports: RunReport[]): RunReport {
  if (reports.length === 0) {
    throw new Error("No reports to merge")
  }

  const model = reports[0].model
  const dataset = reports[0].dataset
  const agent = reports[0].agent
  if (reports.some((report) => report.model !== model || report.dataset !== dataset || report.agent !== agent)) {
    throw new Error("Cannot merge reports with different model, dataset, or agent values")
  }

  const allResults = reports.flatMap((r) => r.instances)
  const startTime = Math.min(...reports.map((r) => r.startTime))
  const endTime = Math.max(...reports.map((r) => r.endTime))

  return generateReport({
    runId: `merged-${reports.map((r) => r.runId).join("+")}`,
    model,
    dataset,
    agent,
    startTime,
    endTime,
    results: allResults,
  })
}
