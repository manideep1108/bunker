// Bunker on Windows runs in a Linux system of its own (WSL). What that changes is asked for here.

import { existsSync } from "node:fs"

/**
 * True when WSL gives this system a network of its own behind Windows, its usual way. Windows itself still
 * reaches Bunker on 127.0.0.1, but no other device on the home network can.
 */
export async function hiddenByWsl() {
  if (process.platform !== "linux" || !existsSync("/usr/bin/wslinfo")) return false
  const child = Bun.spawn(["/usr/bin/wslinfo", "--networking-mode"], { stdout: "pipe", stderr: "ignore" })
  const [mode] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return mode.trim() === "nat"
}
