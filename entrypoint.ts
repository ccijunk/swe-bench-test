import { setupEnv } from "./env"
import { parseCliArgs, main } from "./index"

async function entrypoint() {
  await setupEnv()
  
  const { values, positionals } = parseCliArgs(Bun.argv.slice(2))
  
  await main(values, positionals)
}

entrypoint()