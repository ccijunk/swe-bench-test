import { describe, test, expect } from "bun:test"

const BASE_PORT = 14096

describe("Port arrangement", () => {
  test("port pool generation - concurrency 1", () => {
    const concurrency = 1
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    expect(portPool).toEqual([14096])
  })

  test("port pool generation - concurrency 2", () => {
    const concurrency = 2
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    expect(portPool).toEqual([14096, 14097])
  })

  test("port pool generation - concurrency 3", () => {
    const concurrency = 3
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    expect(portPool).toEqual([14096, 14097, 14098])
  })

  test("port pool generation - concurrency 5", () => {
    const concurrency = 5
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    expect(portPool).toEqual([14096, 14097, 14098, 14099, 14100])
  })

  test("port assignment - instance 0 gets port 14096", () => {
    const concurrency = 3
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    const idx = 0
    const port = portPool[idx % portPool.length]
    expect(port).toBe(14096)
  })

  test("port assignment - instance 1 gets port 14097", () => {
    const concurrency = 3
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    const idx = 1
    const port = portPool[idx % portPool.length]
    expect(port).toBe(14097)
  })

  test("port assignment - instance 2 gets port 14098", () => {
    const concurrency = 3
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    const idx = 2
    const port = portPool[idx % portPool.length]
    expect(port).toBe(14098)
  })

  test("port assignment - cycles back after pool exhausted", () => {
    const concurrency = 3
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    
    expect(portPool[3 % portPool.length]).toBe(14096)
    expect(portPool[4 % portPool.length]).toBe(14097)
    expect(portPool[5 % portPool.length]).toBe(14098)
    expect(portPool[6 % portPool.length]).toBe(14096)
  })

  test("retry 0 uses base port", () => {
    const port = 14096
    const retry = 0
    const retryPort = port + retry * 100
    expect(retryPort).toBe(14096)
  })

  test("retry 1 adds 100 to port", () => {
    const port = 14096
    const retry = 1
    const retryPort = port + retry * 100
    expect(retryPort).toBe(14196)
  })

  test("retry 2 adds 200 to port", () => {
    const port = 14096
    const retry = 2
    const retryPort = port + retry * 100
    expect(retryPort).toBe(14296)
  })

  test("retry on different base port 14097", () => {
    const port = 14097
    expect(port + 0 * 100).toBe(14097)
    expect(port + 1 * 100).toBe(14197)
    expect(port + 2 * 100).toBe(14297)
  })

  test("BUG: concurrent workers can get same port", () => {
    const concurrency = 3
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    
    const runningWorkers = new Set<number>()
    
    const assignPort = (idx: number) => {
      const port = portPool[idx % portPool.length]
      if (runningWorkers.has(port)) {
        return { port, conflict: true }
      }
      runningWorkers.add(port)
      return { port, conflict: false }
    }
    
    assignPort(0)
    assignPort(1)
    assignPort(2)
    
    const result = assignPort(3)
    expect(result.port).toBe(14096)
    expect(result.conflict).toBe(true)
  })

  test("FIX: port allocator with lock - concurrent access safe", async () => {
    const concurrency = 3
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    const activePorts = new Set<number>()
    const portLock = {
      locked: false,
      queue: [] as (() => void)[],
      
      async acquire(): Promise<void> {
        if (!this.locked) {
          this.locked = true
          return
        }
        await new Promise<void>(resolve => this.queue.push(resolve))
      },
      
      release(): void {
        const next = this.queue.shift()
        if (next) {
          next()
        } else {
          this.locked = false
        }
      }
    }
    
    const acquirePort = async (): Promise<number> => {
      await portLock.acquire()
      try {
        for (const port of portPool) {
          if (!activePorts.has(port)) {
            activePorts.add(port)
            return port
          }
        }
        throw new Error("No available ports")
      } finally {
        portLock.release()
      }
    }
    
    const releasePort = async (port: number): Promise<void> => {
      await portLock.acquire()
      try {
        activePorts.delete(port)
      } finally {
        portLock.release()
      }
    }
    
    const ports = await Promise.all([
      acquirePort(),
      acquirePort(),
      acquirePort(),
    ])
    
    expect(ports).toEqual([14096, 14097, 14098])
    expect(activePorts.size).toBe(3)
    
    await expect(acquirePort()).rejects.toThrow("No available ports")
    
    await releasePort(14097)
    expect(activePorts.size).toBe(2)
    
    const port4 = await acquirePort()
    expect(port4).toBe(14097)
    
    await releasePort(14096)
    const port5 = await acquirePort()
    expect(port5).toBe(14096)
  })

  test("combined: 3 workers, 5 instances with possible retries", () => {
    const concurrency = 3
    const portPool = Array.from({ length: concurrency }, (_, i) => BASE_PORT + i)
    
    const scenarios = [
      { idx: 0, retry: 0, expected: 14096 },
      { idx: 1, retry: 0, expected: 14097 },
      { idx: 2, retry: 0, expected: 14098 },
      { idx: 3, retry: 0, expected: 14096 },
      { idx: 0, retry: 1, expected: 14196 },
      { idx: 1, retry: 2, expected: 14297 },
    ]
    
    for (const { idx, retry, expected } of scenarios) {
      const port = portPool[idx % portPool.length]
      const retryPort = port + retry * 100
      expect(retryPort).toBe(expected)
    }
  })
})