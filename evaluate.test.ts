/**
 * Unit tests for evaluate.ts
 */

import { describe, test, expect } from "bun:test"
import { parseEvaluationOutput, mergeEvaluationResults } from "./evaluate"
import type { RunReport, InstanceResult, EvalInstanceResult } from "./types"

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
      evalError: 0,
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
    expect(merged.stats.evalError).toBe(0)
    expect(merged.stats.passRate).toBeCloseTo(66.67, 2)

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

    expect(merged.stats.evaluated).toBe(1)
    expect(merged.stats.evalError).toBe(0)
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

    expect(merged.stats.evalError).toBe(1)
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