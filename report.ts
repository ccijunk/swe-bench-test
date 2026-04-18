/**
 * SWE-bench Report Generator
 */

import type { InstanceResult, RunReport, EvalInstanceResult } from "./types"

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
  lines.push("Statistics")
  lines.push("-".repeat(60))
  lines.push(`Total Instances:    ${report.stats.total}`)
  lines.push(`Completed:          ${report.stats.completed}`)
  lines.push(`Patched:            ${report.stats.patched} (${percentage(report.stats.patched, report.stats.total)})`)
  lines.push(`Empty Patch:        ${report.stats.empty_patch} (${percentage(report.stats.empty_patch, report.stats.total)})`)
  lines.push(`Timeout:            ${report.stats.timeout} (${percentage(report.stats.timeout, report.stats.total)})`)
  lines.push(`Error:              ${report.stats.error} (${percentage(report.stats.error, report.stats.total)})`)
  lines.push(`Avg Duration:       ${formatDuration(report.stats.avgDuration)}`)
  lines.push("")

  // Evaluation results section if available
  if (report.stats.evaluated && report.stats.evaluated > 0) {
    lines.push("-".repeat(60))
    lines.push("Evaluation Results")
    lines.push("-".repeat(60))
    lines.push(`Evaluated:    ${report.stats.evaluated}`)
    lines.push(`Passed:       ${report.stats.passed} (${report.stats.passRate?.toFixed(1)}%)`)
    lines.push(`Failed:       ${report.stats.failed}`)
    lines.push(`Eval Errors:  ${report.stats.eval_error}`)
    lines.push("")
  }

  // Non-patched instance details
  const nonPatched = report.results.filter((r) => r.status !== "patched")
  if (nonPatched.length > 0) {
    lines.push("-".repeat(60))
    lines.push("Non-Patched Instances")
    lines.push("-".repeat(60))
    for (const f of nonPatched.slice(0, 20)) {
      lines.push(`  ${f.instance_id}: ${f.status}${f.error ? ` - ${f.error.slice(0, 50)}` : ""}`)
    }
    if (nonPatched.length > 20) {
      lines.push(`  ... and ${nonPatched.length - 20} more`)
    }
  }

  lines.push("")
  lines.push("=" .repeat(60))

  return lines.join("\n")
}

function percentage(part: number, total: number): string {
  if (total === 0) return "0.0%"
  return ((part / total) * 100).toFixed(1) + "%"
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)

  if (hours > 0) return `${hours}h ${minutes % 60}m ${seconds % 60}s`
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`
  return `${seconds}s`
}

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
