import { describe, expect, test } from "bun:test"
import { generateReport, mergeEvaluation, mapEvaluationRecord } from "./report"

describe("swebench report", () => {
  test("generates runner-only overview with pending evaluation status", () => {
    const report = generateReport({
      runId: "run-1",
      model: "anthropic/claude-sonnet-4-20250514",
      dataset: "lite",
      startTime: 1,
      endTime: 2,
      results: [
        {
          instance_id: "a",
          runner_status: "patched",
          eval_status: "pending",
          patch: "diff --git a/x b/x",
          duration: 10,
          retries: 0,
        },
        {
          instance_id: "b",
          runner_status: "empty_patch",
          eval_status: "pending",
          error: "No changes made - empty patch",
          duration: 11,
          retries: 0,
        },
        {
          instance_id: "c",
          runner_status: "timeout",
          eval_status: "pending",
          error: "timeout",
          duration: 12,
          retries: 1,
        },
        {
          instance_id: "d",
          runner_status: "error",
          eval_status: "pending",
          error: "boom",
          duration: 13,
          retries: 2,
        },
      ],
    })

    expect(report.overview).toEqual({
      patched: 1,
      empty_patch: 1,
      timeout: 1,
      error: 1,
      evaluated: 0,
      passed: 0,
      failed: 0,
      eval_error: 0,
      passRate: 0,
    })
    expect(report.instances.every((item) => item.eval_status === "pending")).toBe(true)
  })

  test("merges evaluation status and marks missing results as errors", () => {
    const report = generateReport({
      runId: "run-2",
      model: "anthropic/claude-sonnet-4-20250514",
      dataset: "lite",
      startTime: 1,
      endTime: 2,
      results: [
        {
          instance_id: "a",
          runner_status: "patched",
          eval_status: "pending",
          patch: "diff --git a/x b/x",
          duration: 10,
          retries: 0,
        },
        {
          instance_id: "b",
          runner_status: "empty_patch",
          eval_status: "pending",
          error: "No changes made - empty patch",
          duration: 11,
          retries: 0,
        },
      ],
    })

    const merged = mergeEvaluation({
      report,
      records: [
        {
          instance_id: "a",
          resolved: true,
        },
      ],
      endTime: 20,
    })

    expect(merged.endTime).toBe(20)
    expect(merged.overview).toEqual({
      patched: 1,
      empty_patch: 1,
      timeout: 0,
      error: 0,
      evaluated: 2,
      passed: 1,
      failed: 0,
      eval_error: 1,
      passRate: 50,
    })
    expect(merged.instances[0].eval_status).toBe("passed")
    expect(merged.instances[1].eval_status).toBe("error")
    expect(merged.instances[1].eval_error).toBe("Missing evaluation result")
  })

  test("maps evaluation records by status text", () => {
    expect(mapEvaluationRecord({ instance_id: "a", status: "resolved" }).status).toBe("passed")
    expect(mapEvaluationRecord({ instance_id: "b", status: "failed" }).status).toBe("failed")
    expect(mapEvaluationRecord({ instance_id: "c", error: "bad" }).status).toBe("error")
    expect(
      mapEvaluationRecord({
        instance_id: "d",
        resolved: false,
        patch_exists: false,
      }).status,
    ).toBe("error")
  })
})
