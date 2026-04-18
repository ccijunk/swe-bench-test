/**
 * SWE-bench Type Definitions
 */

/** Single instance from SWE-bench dataset */
export interface SWEInstance {
  instance_id: string
  repo: string
  base_commit: string
  problem_statement: string
  hints_text?: string
  version: string
  patch?: string
  test_patch?: string
  FAIL_TO_PASS?: string
  PASS_TO_PASS?: string
}

/** Model-generated prediction */
export interface Prediction {
  instance_id: string
  model_name_or_path: string
  model_patch: string
}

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
  /** Evaluation status from SWE-bench harness (defaults to "pending" if not evaluated) */
  eval_status?: "passed" | "failed" | "error" | "pending"
  /** Error from evaluation harness if eval_status is "error" */
  eval_error?: string
}

/** Checkpoint data for resumable runs */
export interface Checkpoint {
  runId: string
  config: RunConfig
  completed: string[]
  results: InstanceResult[]
  startTime: number
}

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
    evaluated?: number
    /** Count of instances that passed harness tests */
    passed?: number
    /** Count of instances that failed harness tests */
    failed?: number
    /** Count of instances with evaluation errors */
    evalError?: number
    /** Pass rate percentage (passed / evaluated * 100) */
    passRate?: number
  }
  results: InstanceResult[]
}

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

/** Dataset information */
export const DATASETS = {
  lite: {
    name: "princeton-nlp/SWE-bench_Lite",
    split: "test",
    count: 300,
  },
  verified: {
    name: "princeton-nlp/SWE-bench_Verified",
    split: "test",
    count: 500,
  },
  full: {
    name: "princeton-nlp/SWE-bench",
    split: "test",
    count: 2294,
  },
} as const
