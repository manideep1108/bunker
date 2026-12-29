// Live readings from this Mac: memory, swap, heat and disk. Everything the governor decides is checked against these.

import { statfs } from "node:fs/promises"
import { cpus, freemem, release, totalmem, type } from "node:os"

export type Pressure = "normal" | "warn" | "critical" | "unknown"
export type Thermal = "nominal" | "throttled" | "unknown"

export type SystemFacts = {
  readonly chip: string
  readonly memoryBytes: number
  readonly performanceCores: number
  readonly efficiencyCores: number
  readonly os: string
  /** A graphics card with memory of its own. Models live there, so `memoryBytes` is the card's. */
  readonly gpu?: { readonly name: string; readonly systemMemoryBytes: number }
}

export type SystemSample = {
  /** App memory + wired + compressed, as Activity Monitor's "Memory Used". */
  readonly usedBytes: number
  readonly swapUsedBytes: number
  readonly pressure: Pressure
  readonly thermal: Thermal
  /** Percentage of full CPU speed macOS allows right now; under 100 means the Mac is hot. */
  readonly speedLimit: number
  readonly at: number
}

export type DiskUsage = { readonly freeBytes: number; readonly totalBytes: number }

/** What a command prints, or nothing on a machine that does not have it: Bunker's tests also run on Linux. */
async function run(command: readonly string[]) {
  if (!Bun.which(command[0])) return ""
  const child = Bun.spawn([...command], { stdout: "pipe", stderr: "ignore" })
  const text = await new Response(child.stdout).text()
  await child.exited
  return text
}

const number = (text: string) => Number(text.trim()) || 0

const MiB = 1024 * 1024

/** What `nvidia-smi` says of the first card: its name, and its memory in all and in use. Nothing without one. */
export function parseCard(text: string) {
  const [name, total, used, slowed] = (text.trim().split("\n")[0] ?? "").split(",").map((part) => part.trim())
  const totalBytes = Number(total) * MiB
  if (!name || !(totalBytes > 0)) return undefined
  return { name, totalBytes, usedBytes: (Number(used) || 0) * MiB, hot: slowed === "Active" }
}

/** WSL keeps the card's tools in a folder that is not always on the path. */
const nvidia = () => Bun.which("nvidia-smi") ?? Bun.which("/usr/lib/wsl/lib/nvidia-smi")

async function card() {
  const tool = process.platform === "linux" ? nvidia() : null
  if (!tool) return undefined
  const fields = "name,memory.total,memory.used,clocks_event_reasons.hw_thermal_slowdown"
  return parseCard(await run([tool, `--query-gpu=${fields}`, "--format=csv,noheader,nounits"]))
}

/** Linux has no word for memory pressure, so it is read from how much memory programs could still get. */
export function parsePressure(meminfo: string): Pressure {
  const field = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(meminfo)?.[1] ?? Number.NaN)
  const share = field("MemAvailable") / field("MemTotal")
  if (!Number.isFinite(share)) return "unknown"
  return share < 0.04 ? "critical" : share < 0.08 ? "warn" : "normal"
}

export async function facts(): Promise<SystemFacts> {
  const [gpu, chip, memory, performance, efficiency, os] = await Promise.all([
    card(),
    run(["sysctl", "-n", "machdep.cpu.brand_string"]),
    run(["sysctl", "-n", "hw.memsize"]),
    run(["sysctl", "-n", "hw.perflevel0.physicalcpu"]),
    run(["sysctl", "-n", "hw.perflevel1.physicalcpu"]),
    run(["sw_vers", "-productVersion"]),
  ])
  // Where macOS's own commands say nothing, the machine is described as far as any system can.
  const cores = cpus()
  return {
    chip: gpu?.name ?? (chip.trim() || cores[0]?.model || "unknown"),
    memoryBytes: gpu?.totalBytes ?? (number(memory) || totalmem()),
    performanceCores: number(performance) || cores.length,
    efficiencyCores: number(efficiency),
    os: os.trim() ? `macOS ${os.trim()}` : `${type()} ${release()}`,
    ...(gpu ? { gpu: { name: gpu.name, systemMemoryBytes: totalmem() } } : {}),
  }
}

export async function sample(): Promise<SystemSample> {
  const [gpu, meminfo, vm, swap, level, therm] = await Promise.all([
    card(),
    process.platform === "linux"
      ? Bun.file("/proc/meminfo")
          .text()
          .catch(() => "")
      : "",
    run(["vm_stat"]),
    run(["sysctl", "-n", "vm.swapusage"]),
    run(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"]),
    run(["pmset", "-g", "therm"]),
  ])
  const pageSize = Number(/page size of (\d+) bytes/.exec(vm)?.[1] ?? 16384)
  const pages = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(vm)?.[1] ?? 0)
  const used =
    (pages("Pages active") +
      pages("Pages wired down") +
      pages("Pages occupied by compressor") -
      pages("Pages purgeable")) *
    pageSize
  const swapUsedMB = Number(/used = ([\d.]+)M/.exec(swap)?.[1] ?? 0)
  const pressures: Record<string, Pressure> = { "1": "normal", "2": "warn", "4": "critical" }
  const limit = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(therm)?.[1]
  const speedLimit = limit === undefined ? 100 : Number(limit)
  return {
    usedBytes: gpu?.usedBytes ?? (vm ? Math.max(0, used) : totalmem() - freemem()),
    swapUsedBytes: Math.round(swapUsedMB * 1024 * 1024),
    pressure: pressures[level.trim()] ?? parsePressure(meminfo),
    thermal: gpu
      ? gpu.hot
        ? "throttled"
        : "nominal"
      : therm.trim() === ""
        ? "unknown"
        : speedLimit < 100
          ? "throttled"
          : "nominal",
    speedLimit,
    at: Date.now(),
  }
}

export async function disk(path: string): Promise<DiskUsage> {
  const stats = await statfs(path)
  return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize }
}
