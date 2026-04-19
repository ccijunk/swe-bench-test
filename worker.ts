/**
 * SWE-bench Worker - Process single instance
 */

import { spawn, type Subprocess } from "bun"
import { $ } from "bun"
import path from "path"
import fs from "fs/promises"
import os from "os"
import type { SWEInstance, RunConfig, InstanceResult } from "./types"
import { buildPrompt } from "./prompt"

class InactivityError extends Error {
  constructor(message = "Session became inactive before producing a patch") {
    super(message)
    this.name = "InactivityError"
  }
}

export interface WorkerStats {
  instanceId: string
  eventCount: number
  charCount: number
  lastEventType: string
}

const MAX_RETRIES = 3

interface Context {
  dir: string
  proc?: Subprocess
  url?: string
  port: number
}

/** Clone repository to temp directory */
async function cloneRepo(instance: SWEInstance): Promise<string> {
  const base = path.join(os.tmpdir(), "swebench")
  await fs.mkdir(base, { recursive: true })

  const dir = path.join(base, `${instance.instance_id.replace(/[/\\:]/g, "_")}-${Date.now()}`)
  const url = `https://github.com/${instance.repo}.git`

  console.log(`[worker] Cloning ${url} to ${dir}`)
  
  // Clone repo (no shallow clone as we need to checkout specific commit)
  const clone = await $`git clone --filter=blob:none ${url} ${dir}`.quiet().nothrow()
  if (clone.exitCode !== 0) {
    console.log(`[worker] Filter clone failed, trying regular clone`)
    await $`git clone ${url} ${dir}`.quiet().nothrow()
  }

  console.log(`[worker] Checking out ${instance.base_commit}`)
  
  // Checkout to base_commit
  const checkout = await $`git -C ${dir} checkout ${instance.base_commit}`.quiet().nothrow()
  if (checkout.exitCode !== 0) throw new Error(`Failed to checkout ${instance.base_commit}`)

  console.log(`[worker] Clone complete: ${dir}`)
  return dir
}

/** Start opencode server */
async function startServer(dir: string, port: number): Promise<{ proc: Subprocess; url: string }> {
  console.log(`[worker] Starting opencode server on port ${port}, cwd: ${dir}`)
  
  const proc = spawn({
    cmd: ["opencode", "serve", `--hostname=127.0.0.1`, `--port=${port}`],
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      OPENCODE_AUTO_APPROVE: "1",
    },
  })

  // Log stderr
  const stderrReader = proc.stderr.getReader()
  const readStderr = async () => {
    while (true) {
      const { done, value } = await stderrReader.read()
      if (done) break
      console.log(`[worker] Server stderr: ${new TextDecoder().decode(value)}`)
    }
  }
  readStderr().catch(() => {})

  // Wait for server to start
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      console.log(`[worker] Server start timeout after 30s`)
      reject(new Error("Server start timeout"))
    }, 30000)
    let output = ""
    const reader = proc.stdout.getReader()

    const read = async () => {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          console.log(`[worker] Server stdout stream ended`)
          break
        }
        output += new TextDecoder().decode(value)
        console.log(`[worker] Server stdout: ${output.slice(-500)}`)
        if (output.includes("opencode server listening")) {
          const match = output.match(/on\s+(https?:\/\/[^\s]+)/)
          if (match) {
            clearTimeout(timer)
            console.log(`[worker] Server started at ${match[1]}`)
            resolve(match[1])
            return
          }
        }
      }
    }
    read().catch(reject)
  })

  return { proc, url }
}

/** Wait for session completion */
async function waitForCompletion(
  serverUrl: string,
  sessionId: string,
  timeout: number,
  instanceId: string,
  onStats?: (stats: WorkerStats) => void,
): Promise<void> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeout)
  const heartbeatWindowMs = 60000

  let lastActivityAt = Date.now()
  let sawHeartbeat = false
  let eventCount = 0
  let charCount = 0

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

          const eventStr = JSON.stringify(event)
          eventCount++
          charCount += eventStr.length

          onStats?.({
            instanceId,
            eventCount,
            charCount,
            lastEventType: event.type,
          })

          if (eventType === "session.idle" && event.properties?.sessionID === sessionId) {
            return
          }

          if (eventType === "heartbeat" || eventType === "server.heartbeat") {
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

/** Extract git diff as patch (SWE-bench harness compatible format) */
async function extractPatch(dir: string): Promise<string> {
  await $`git -C ${dir} add -A`.quiet().nothrow()
  const diff = await $`git -C ${dir} diff --cached`.quiet().text()
  await $`git -C ${dir} reset`.quiet().nothrow()
  return diff.trim()
}

/** Cleanup temp directory */
async function cleanup(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
}

const FOLLOW_UP_PROMPTS = [
  "You haven't made any changes yet. Please continue and make the necessary code changes to fix the bug described in the problem statement.",
  "The bug still needs to be fixed. Locate the relevant files mentioned in the problem statement and make targeted changes to address the issue.",
  "This is critical. Please make at least one code change. Start by reading the files mentioned in the problem statement, then edit them to fix the bug.",
]

/** Send follow-up message to session */
async function sendFollowUp(url: string, sessionId: string, text: string, timeout: number): Promise<void> {
  console.log(`[worker] Sending follow-up: "${text.slice(0, 60)}..."`)

  const response = await fetch(`${url}/session/${sessionId}/prompt_async`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      parts: [{ type: "text", text }],
    }),
    timeout,
  })

  if (!response.ok) throw new Error(`Failed to send follow-up: ${response.statusText}`)
}

/** Execute single attempt */
async function attempt(
  instance: SWEInstance,
  config: RunConfig,
  port: number,
  startTime: number,
  onStats?: (stats: WorkerStats) => void,
): Promise<{ result?: InstanceResult; error?: string; ctx?: Context }> {
  console.log(`[worker] Starting attempt for ${instance.instance_id}`)
  
  const dir = await cloneRepo(instance)
  const ctx: Context = { dir, port }

  const { proc, url } = await startServer(dir, port)
  ctx.proc = proc
  ctx.url = url

  // Create session
  console.log(`[worker] Creating session at ${url}`)
  const res = await fetch(`${url}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: `SWE-bench: ${instance.instance_id}`,
      permission: [
        { permission: "bash", action: "allow", pattern: "*" },
        { permission: "write", action: "allow", pattern: "*" },
        { permission: "edit", action: "allow", pattern: "*" },
        { permission: "read", action: "allow", pattern: "*" },
        { permission: "glob", action: "allow", pattern: "*" },
        { permission: "grep", action: "allow", pattern: "*" },
        { permission: "list", action: "allow", pattern: "*" },
        { permission: "question", action: "deny", pattern: "*" },
      ],
    }),
  })

  if (!res.ok) throw new Error(`Failed to create session: ${res.statusText}`)

  const session = await res.json()
  console.log(`[worker] Session created: ${session.id}`)
  
  const prompt = buildPrompt(instance)
  const model = config.model.includes("/") ? config.model.split("/") : ["anthropic", config.model]
  console.log(`[worker] Using model: provider=${model[0]}, model=${model[1]}`)
  console.log(`[worker] Prompt length: ${prompt.length} chars`)

  console.log(`[worker] Sending prompt to session ${session.id}`)
  const send = await fetch(`${url}/session/${session.id}/prompt_async`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      agent: config.agent || "build",
      model: { providerID: model[0], modelID: model[1] },
      parts: [{ type: "text", text: prompt }],
    }),
    timeout: Math.min(config.timeout, 30000),
  })

  if (!send.ok) {
    const errorText = await send.text()
    console.log(`[worker] Failed to send prompt: ${send.statusText} - ${errorText}`)
    throw new Error(`Failed to send prompt: ${send.statusText}`)
  }

  console.log(`[worker] Prompt accepted asynchronously`)

  let patch = ""
  let needsFollowUp = false

  try {
    const elapsed = Date.now() - startTime
    const remaining = config.timeout - elapsed
    await waitForCompletion(url, session.id, remaining, instance.instance_id, onStats)
  } catch (error) {
    if (error instanceof InactivityError) {
      needsFollowUp = true
    } else {
      throw error
    }
  }

  console.log(`[worker] Extracting patch from ${dir}`)
  patch = await extractPatch(dir)
  console.log(`[worker] Patch length: ${patch.length} chars`)

  for (const followUp of FOLLOW_UP_PROMPTS) {
    if (patch && !needsFollowUp) break
    needsFollowUp = false

    const elapsed = Date.now() - startTime
    const remaining = config.timeout - elapsed
    if (remaining < 60000) {
      console.log(`[worker] Not enough time for follow-up (${remaining}ms remaining)`)
      break
    }

    console.log(`[worker] Empty patch or inactivity, sending follow-up`)
    await sendFollowUp(url, session.id, followUp, remaining)

    try {
      await waitForCompletion(url, session.id, remaining, instance.instance_id, onStats)
    } catch (error) {
      if (!(error instanceof InactivityError)) throw error
    }

    patch = await extractPatch(dir)
    console.log(`[worker] After follow-up, patch length: ${patch.length} chars`)
  }
  
  ctx.proc?.kill()
  await cleanup(dir)

  return { result: patch ? { patch } : undefined, ctx }
}

/** Process single instance */
export async function processInstance(
  instance: SWEInstance,
  config: RunConfig,
  port: number,
  onStats?: (stats: WorkerStats) => void,
): Promise<InstanceResult> {
  const start = Date.now()

  for (let retry = 0; retry < MAX_RETRIES; retry++) {
    const retryPort = port + retry * 100
    console.log(`[worker] Attempt ${retry + 1}/${MAX_RETRIES} using port ${retryPort}`)
    
    const { result, error, ctx } = await attempt(instance, config, retryPort, start, onStats).catch(async (e) => {
      const msg = e instanceof Error ? e.message : String(e)
      return { error: msg, result: undefined, ctx: undefined };
    })

    if (result?.patch) {
      return {
        instance_id: instance.instance_id,
        status: "patched",
        patch: result.patch,
        duration: Date.now() - start,
        retries: retry,
        eval_status: "pending",
      }
    }

    // Cleanup before retry
    if (ctx?.proc) ctx.proc.kill()
    if (ctx?.dir) await cleanup(ctx.dir)

    // Empty patch - may retry or return
    if (result && !result.patch) {
      if (retry < MAX_RETRIES - 1) {
        console.log(`[worker] Empty patch after follow-ups, retrying with fresh session`)
        continue
      }
      return {
        instance_id: instance.instance_id,
        status: "empty_patch",
        error: "No changes made",
        duration: Date.now() - start,
        retries: retry,
        eval_status: "pending",
      }
    }

    // Don't retry on timeout
    if (error?.includes("timed out") || error?.includes("timeout") || error?.includes("abort")) {
      return {
        instance_id: instance.instance_id,
        status: "timeout",
        error,
        duration: Date.now() - start,
        retries: retry,
        eval_status: "pending",
      }
    }
    
    console.log(`[worker] Retrying due to error: ${error}`)
  }

  return {
    instance_id: instance.instance_id,
    status: "error",
    error: "Max retries exceeded",
    duration: Date.now() - start,
    retries: MAX_RETRIES,
    eval_status: "pending",
  }
}
