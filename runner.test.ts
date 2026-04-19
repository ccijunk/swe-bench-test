import { describe, test, expect } from "bun:test"

const BASE_PORT = 14096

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

describe("Port allocator", () => {
  test("createPortPool - concurrency 1", () => {
    expect(createPortPool(1)).toEqual([14096])
  })

  test("createPortPool - concurrency 3", () => {
    expect(createPortPool(3)).toEqual([14096, 14097, 14098])
  })

  test("createPortPool - concurrency 5", () => {
    expect(createPortPool(5)).toEqual([14096, 14097, 14098, 14099, 14100])
  })

  test("acquirePort returns first available port", async () => {
    const allocator = createPortAllocator(createPortPool(3))
    const port = await allocator.acquirePort()
    expect(port).toBe(14096)
  })

  test("acquirePort returns each port once before exhaustion", async () => {
    const allocator = createPortAllocator(createPortPool(3))
    const ports = await Promise.all([
      allocator.acquirePort(),
      allocator.acquirePort(),
      allocator.acquirePort(),
    ])
    expect(ports.sort()).toEqual([14096, 14097, 14098])
  })

  test("acquirePort throws when pool exhausted", async () => {
    const allocator = createPortAllocator(createPortPool(2))
    await allocator.acquirePort()
    await allocator.acquirePort()
    await expect(allocator.acquirePort()).rejects.toThrow("No available ports")
  })

  test("releasePort makes port available again", async () => {
    const allocator = createPortAllocator(createPortPool(2))
    const port = await allocator.acquirePort()
    await allocator.releasePort(port)
    const reusedPort = await allocator.acquirePort()
    expect(reusedPort).toBe(port)
  })

  test("full cycle: acquire, release, reacquire", async () => {
    const allocator = createPortAllocator(createPortPool(3))
    
    const p1 = await allocator.acquirePort()
    const p2 = await allocator.acquirePort()
    await allocator.releasePort(p1)
    const p3 = await allocator.acquirePort()
    
    expect(p1).toBe(14096)
    expect(p2).toBe(14097)
    expect(p3).toBe(14096) // p1 was released, so 14096 is available again
  })

  test("concurrent workers get unique ports", async () => {
    const allocator = createPortAllocator(createPortPool(3))
    const acquiredPorts = new Set<number>()
    
    const worker = async (id: number): Promise<number> => {
      const port = await allocator.acquirePort()
      acquiredPorts.add(port)
      await new Promise(r => setTimeout(r, 10))
      await allocator.releasePort(port)
      return port
    }
    
    const ports = await Promise.all([worker(0), worker(1), worker(2)])
    expect(ports.length).toBe(3)
    expect(new Set(ports).size).toBe(3) // all unique
  })
})