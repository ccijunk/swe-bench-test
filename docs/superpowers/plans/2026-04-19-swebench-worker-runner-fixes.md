# SWE-bench Worker and Runner Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix worker completion handling, add live per-worker metrics logging, and replace unsafe modulo-based port assignment with a real allocator.

**Architecture:** Keep the current `worker.ts` and `runner.ts` split. Add heartbeat-aware completion logic and worker metrics emission inside `worker.ts`, then centralize port ownership in `runner.ts` so ports are acquired and released based on active work instead of instance index.

**Tech Stack:** Bun, TypeScript, fetch/SSE stream parsing, Bun test.

---

## File Structure

| File | Action | Responsibility |
|------|--------|----------------|
| `worker.ts` | Modify | Detect heartbeat/inactivity while reading SSE events, emit per-worker metrics, and surface follow-up-triggering errors |
| `runner.ts` | Modify | Add a safe port allocator, track live worker metrics, and render one-line progress output |
| `runner.test.ts` | Modify | Replace modulo-based assumptions with allocator tests that match real concurrency behavior |

---

### Plan 1: Heartbeat-Aware `waitForCompletion()` That Triggers Follow-Up Logic

**Files:**
- Modify: `worker.ts:110-164`
- Modify: `worker.ts:267-292`

- [ ] **Step 1: Add explicit inactivity error type near the top of `worker.ts`**

```typescript
class InactivityError extends Error {
  constructor(message = "Session became inactive before producing a patch") {
    super(message)
    this.name = "InactivityError"
  }
}
```

- [ ] **Step 2: Extend `waitForCompletion()` to track the last useful event and throw on heartbeat-only inactivity**

```typescript
async function waitForCompletion(serverUrl: string, sessionId: string, timeout: number): Promise<void> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeout)
  const heartbeatWindowMs = 60000

  let lastActivityAt = Date.now()
  let sawHeartbeat = false

  try {
    const response = await fetch(`${serverUrl}/event`, {
      signal: controller.signal,
    })

    if (!response.body) throw new Error("No response body")

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const messages = buffer.split("\n\n")
      buffer = messages.pop() || ""

      for (const message of messages) {
        for (const line of message.split("\n")) {
          if (!line.startsWith("data:")) continue

          const event = JSON.parse(line.slice(5).trim())
          const eventType = event.type
          const now = Date.now()

          if (eventType === "session.idle" && event.properties?.sessionID === sessionId) {
            return
          }

          if (eventType === "heartbeat") {
            sawHeartbeat = true
            if (now - lastActivityAt >= heartbeatWindowMs) {
              throw new InactivityError(`Only heartbeat events received for ${heartbeatWindowMs}ms`)
            }
            continue
          }

          lastActivityAt = now
        }
      }
    }

    if (sawHeartbeat) {
      throw new InactivityError("Event stream ended after heartbeat without session idle")
    }
  } finally {
    clearTimeout(timeoutId)
  }
}
```

- [ ] **Step 3: Update the follow-up loop to treat `InactivityError` like an empty patch signal instead of a hard failure**

```typescript
  let patch = ""
  let needsFollowUp = false

  try {
    const elapsed = Date.now() - startTime
    const remaining = config.timeout - elapsed
    await waitForCompletion(url, session.id, remaining)
  } catch (error) {
    if (error instanceof InactivityError) {
      needsFollowUp = true
    } else {
      throw error
    }
  }

  patch = await extractPatch(dir)

  for (const followUp of FOLLOW_UP_PROMPTS) {
    if (patch && !needsFollowUp) break
    needsFollowUp = false

    const elapsed = Date.now() - startTime
    const remaining = config.timeout - elapsed
    if (remaining < 60000) break

    await sendFollowUp(url, session.id, followUp, remaining)

    try {
      await waitForCompletion(url, session.id, remaining)
    } catch (error) {
      if (!(error instanceof InactivityError)) throw error
    }

    patch = await extractPatch(dir)
  }
```

- [ ] **Step 4: Add a focused regression test plan before implementation**

Run after implementation: `bun test runner.test.ts`
Expected: existing test file still passes while worker changes compile cleanly.

- [ ] **Step 5: Verify the heartbeat flow manually with one instance**

Run: `bun run index.ts --dataset smoke --concurrency 1 --timeout 180000`
Expected: if the stream stalls on heartbeat-only traffic, worker sends a follow-up instead of ending as `timeout` or `error`.

- [ ] **Step 6: Commit**

```bash
git add worker.ts
git commit -m "fix: retry stalled sessions with follow-up prompts"
```

---

### Plan 2: Single-Line Live Log for Worker Event Count and Character Count

**Files:**
- Modify: `worker.ts:110-164`
- Modify: `runner.ts:63-84`
- Modify: `runner.ts:141-186`

- [ ] **Step 1: Define a small metrics callback interface in `worker.ts` instead of writing progress directly from the worker**

```typescript
interface WorkerStats {
  instanceId: string
  eventCount: number
  charCount: number
  lastEventType: string
}
```

```typescript
export async function processInstance(
  instance: SWEInstance,
  config: RunConfig,
  port: number,
  onStats?: (stats: WorkerStats) => void,
): Promise<InstanceResult> {
```

- [ ] **Step 2: Emit stats from `waitForCompletion()` every time an event is parsed**

```typescript
let eventCount = 0
let charCount = 0

const eventStr = JSON.stringify(event)
eventCount++
charCount += eventStr.length

onStats?.({
  instanceId: instance.instance_id,
  eventCount,
  charCount,
  lastEventType: event.type,
})
```

- [ ] **Step 3: Add runner-side live metrics storage keyed by worker instance**

```typescript
const liveStats = new Map<string, { eventCount: number; charCount: number; lastEventType: string }>()
let lastRenderAt = 0
```

```typescript
const updateWorkerStats = (stats: WorkerStats): void => {
  liveStats.set(stats.instanceId, {
    eventCount: stats.eventCount,
    charCount: stats.charCount,
    lastEventType: stats.lastEventType,
  })

  const now = Date.now()
  if (now - lastRenderAt >= 1000) {
    renderLiveLine()
    lastRenderAt = now
  }
}
```

- [ ] **Step 4: Render one refreshed line that includes active worker stats**

```typescript
function renderLiveLine(): void {
  const workers = Array.from(liveStats.entries())
    .map(([instanceId, stats]) => `${instanceId}: e=${stats.eventCount} c=${stats.charCount} t=${stats.lastEventType}`)
    .join(" | ")

  process.stdout.write(`\r${workers}`)
}
```

Keep the existing summary progress line, but combine it with worker metrics into the same render path so one update overwrites the previous line instead of printing a new line per event.

- [ ] **Step 5: Clear worker stats when a task finishes so stale lines disappear**

```typescript
liveStats.delete(instance.instance_id)
renderLiveLine()
```

- [ ] **Step 6: Verify with concurrent smoke run**

Run: `bun run index.ts --dataset smoke --concurrency 2 --timeout 180000`
Expected: terminal shows one continuously refreshed line with each active worker's event count and char count, not a new line for every event.

- [ ] **Step 7: Commit**

```bash
git add worker.ts runner.ts
git commit -m "feat: show live per-worker event metrics"
```

---

### Plan 3: Replace Modulo Port Assignment With a Real Allocator

**Files:**
- Modify: `runner.ts:12-19`
- Modify: `runner.ts:138-186`
- Modify: `runner.test.ts:1-207`

- [ ] **Step 1: Extract port allocation into small helpers in `runner.ts`**

```typescript
function createPortPool(concurrency: number): number[] {
  return Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
}

function createPortAllocator(portPool: number[]) {
  const activePorts = new Set<number>()
  const waiters: Array<() => void> = []
  let locked = false

  const acquireLock = async (): Promise<void> => {
    if (!locked) {
      locked = true
      return
    }
    await new Promise<void>((resolve) => waiters.push(resolve))
  }

  const releaseLock = (): void => {
    const next = waiters.shift()
    if (next) {
      next()
      return
    }
    locked = false
  }

  return {
    async acquirePort(): Promise<number> {
      await acquireLock()
      try {
        for (const port of portPool) {
          if (!activePorts.has(port)) {
            activePorts.add(port)
            return port
          }
        }
        throw new Error("No available ports")
      } finally {
        releaseLock()
      }
    },
    async releasePort(port: number): Promise<void> {
      await acquireLock()
      try {
        activePorts.delete(port)
      } finally {
        releaseLock()
      }
    },
  }
}
```

- [ ] **Step 2: Replace `idx % portPool.length` in `processOne()` with allocator ownership**

```typescript
const portPool = createPortPool(config.concurrency)
const portAllocator = createPortAllocator(portPool)

const processOne = async (instance: SWEInstance): Promise<InstanceResult> => {
  const port = await portAllocator.acquirePort()
  try {
    return await processInstance(instance, config, port, updateWorkerStats)
  } finally {
    await portAllocator.releasePort(port)
  }
}
```

This keeps concurrency control and port control aligned: a port belongs to an active worker until that worker fully exits.

- [ ] **Step 3: Update `runner.test.ts` to validate allocator behavior instead of modulo reuse**

Keep these test groups:

```typescript
test("port pool generation - concurrency 3", () => {
  expect(createPortPool(3)).toEqual([14096, 14097, 14098])
})

test("acquirePort returns each free port once before reuse", async () => {
  const allocator = createPortAllocator(createPortPool(3))
  await expect(Promise.all([
    allocator.acquirePort(),
    allocator.acquirePort(),
    allocator.acquirePort(),
  ])).resolves.toEqual([14096, 14097, 14098])
})

test("released port becomes available again", async () => {
  const allocator = createPortAllocator(createPortPool(3))
  const port = await allocator.acquirePort()
  await allocator.releasePort(port)
  await expect(allocator.acquirePort()).resolves.toBe(port)
})
```

Remove or rewrite tests that encode the buggy modulo behavior as the normal assignment strategy.

- [ ] **Step 4: Run the unit tests for the allocator**

Run: `bun test runner.test.ts`
Expected: all port arrangement tests pass and describe allocator semantics, not index cycling.

- [ ] **Step 5: Run an end-to-end concurrency check**

Run: `bun run index.ts --dataset smoke --concurrency 3 --timeout 180000`
Expected: no two active workers attempt to bind the same base port, and retries still use `port + retry * 100` within a worker.

- [ ] **Step 6: Commit**

```bash
git add runner.ts runner.test.ts
git commit -m "fix: allocate ports by active worker ownership"
```

---

## Self-Review

1. Spec coverage: all three user requests are mapped directly to one plan section each.
2. Placeholder scan: no `TODO` or hand-wavy “add handling” steps remain; each section names exact files and concrete code changes.
3. Type consistency: `WorkerStats`, `InactivityError`, `createPortPool`, and `createPortAllocator` are named consistently across all sections.

Plan complete and saved to `docs/superpowers/plans/2026-04-19-swebench-worker-runner-fixes.md`. Two execution options:

**1. Subagent-Driven (recommended)** - I dispatch a fresh subagent per task, review between tasks, fast iteration

**2. Inline Execution** - Execute tasks in this session using executing-plans, batch execution with checkpoints

Which approach?
