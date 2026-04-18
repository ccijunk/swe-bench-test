import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { buildEvaluationCommand, loadEvaluationRecords } from "./evaluation"
import { run } from "./runner"

async function temp() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "swebench-eval-"))
  return {
    path: dir,
    [Symbol.asyncDispose]: async () => {
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
}

describe("swebench evaluation", () => {
  test("exports the runner workflow", () => {
    expect(typeof run).toBe("function")
  })

  test("builds the official harness command", () => {
    expect(
      buildEvaluationCommand({
        dataset: "princeton-nlp/SWE-bench_Lite",
        predictionsPath: "/tmp/run/predictions.jsonl",
        runId: "run-1",
        maxWorkers: 4,
      }),
    ).toEqual([
      "python",
      "-m",
      "swebench.harness.run_evaluation",
      "--dataset_name",
      "princeton-nlp/SWE-bench_Lite",
      "--predictions_path",
      "/tmp/run/predictions.jsonl",
      "--max_workers",
      "4",
      "--run_id",
      "run-1",
    ])
  })

  test("loads per-instance report.json files from an evaluation directory", async () => {
    await using dir = await temp()
    const root = path.join(dir.path, "evaluation_results", "run-1", "model-a", "a")
    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(path.join(root, "report.json"), JSON.stringify({ a: { resolved: true } }))

    const root2 = path.join(dir.path, "evaluation_results", "run-1", "model-a", "b")
    await fs.mkdir(root2, { recursive: true })
    await fs.writeFile(path.join(root2, "report.json"), JSON.stringify({ b: { resolved: false } }))

    const records = await loadEvaluationRecords(dir.path, "run-1")

    expect(records).toHaveLength(2)
    expect(records[0].instance_id).toBe("a")
    expect(records[0].status).toBe("passed")
    expect(records[1].status).toBe("failed")
  })
})
