import fs from "fs/promises"
import path from "path"

const AUTH_DIR = "/root/.local/share/opencode"
const AUTH_FILE = path.join(AUTH_DIR, "auth.json")
const CONFIG_DIR = "/root/.config/opencode"
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json")

export async function setupEnv(): Promise<void> {
  await fs.mkdir(AUTH_DIR, { recursive: true })
  await fs.mkdir(CONFIG_DIR, { recursive: true })

  if (!process.env.DASHSCOPE_API_KEY) {
    console.error("Error: DASHSCOPE_API_KEY is required")
    process.exit(1)
  }

  await fs.writeFile(AUTH_FILE, JSON.stringify({
    "alibaba-cn": {
      key: process.env.DASHSCOPE_API_KEY
    }
  }, null, 2))
  await fs.chmod(AUTH_FILE, 0o600)
  console.log("Configured alibaba-cn provider")

  const timeoutMs = (parseInt(process.env.TIMEOUT || "600", 10)) * 1000
  await fs.writeFile(CONFIG_FILE, JSON.stringify({
    "$schema": "https://opencode.ai/config.json",
    "provider": {
      "alibaba-cn": {
        "options": {
          "timeout": timeoutMs
        }
      }
    }
  }, null, 2))
  await fs.chmod(CONFIG_FILE, 0o600)
  console.log(`Configured opencode provider timeout: ${timeoutMs}ms`)
}