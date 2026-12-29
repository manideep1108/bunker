// The worker for NVIDIA cards, run for real against a stand-in for stable-diffusion.cpp's server.

import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { startWorker, type WorkerEvent } from "../src/worker"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

/** Answers like `sd-server`: "slow" goes on until it is cancelled, "bad" fails, anything else is made at once. */
const SERVER = `#!${process.execPath}
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
const jobs = new Map()
appendFileSync(process.env.TRACE, JSON.stringify({ args, pid: process.pid }) + "\\n")
const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.from("0000020000000180", "hex")])
Bun.serve({ hostname: "127.0.0.1", port: Number(args[args.indexOf("--listen-port") + 1]), async fetch(request) {
  const route = new URL(request.url).pathname
  if (route.endsWith("/capabilities")) return Response.json({})
  if (route.endsWith("/img_gen")) {
    const body = await request.json()
    appendFileSync(process.env.TRACE, JSON.stringify({ body }) + "\\n")
    const id = "job" + jobs.size
    jobs.set(id, body.prompt === "slow" ? "generating" : body.prompt === "bad" ? "failed" : "completed")
    return Response.json({ id }, { status: 202 })
  }
  const [, id, cancel] = /jobs\\/(\\w+)(\\/cancel)?$/.exec(route)
  if (cancel) jobs.set(id, "cancelled")
  const status = jobs.get(id)
  return Response.json({ status, progress: { stage: "sampling", completed: 1, total: 4 },
    error: status === "failed" ? { message: "out of memory" } : null,
    result: status === "completed" ? { images: [{ b64_json: png.toString("base64") }] } : null })
}})
`

async function start() {
  const root = await mkdtemp(path.join(tmpdir(), "bunker-sdcpp-"))
  const model = path.join(root, "flux2-klein-4b-gguf")
  await Promise.all(
    ["transformer", "text_encoder", "vae"].map(async (part) => {
      await mkdir(path.join(model, part), { recursive: true })
      await writeFile(path.join(model, part, "weights.gguf"), "")
    }),
  )
  const server = path.join(root, "sd-server")
  const trace = path.join(root, "trace")
  await writeFile(server, SERVER)
  await chmod(server, 0o755)
  const events: WorkerEvent[] = []
  const waiting = new Set<() => void>()
  const worker = startWorker({
    command: [Bun.which("python3")!, path.join(import.meta.dir, "../worker/worker_sdcpp.py")],
    env: { BUNKER_SD_SERVER: server, TRACE: trace, PYTHONDONTWRITEBYTECODE: "1" },
    logPath: path.join(root, "worker.log"),
    onEvent(event) {
      events.push(event)
      waiting.forEach((check) => check())
    },
  })
  cleanup.push(
    () => rm(root, { recursive: true, force: true }),
    () => worker.kill(),
  )
  const until = (name: WorkerEvent["event"]) =>
    new Promise<WorkerEvent>((resolve) => {
      const check = () => {
        const at = events.findIndex((event) => event.event === name)
        if (at === -1) return
        waiting.delete(check)
        resolve(events.splice(0, at + 1).at(-1)!)
      }
      waiting.add(check)
      check()
    })
  const load = () =>
    worker.send({ cmd: "load", model_path: model, variant: "flux2-klein-4b", kind: "text" }) && until("loaded")
  const make = (id: string, prompt: string) =>
    worker.send({ cmd: "generate", id, prompt, width: 512, height: 384, steps: 4, seed: 7, out: `${root}/${id}.png` })
  const traced = async () =>
    (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args?: string[]; pid?: number; body?: Record<string, unknown> })
  return { root, model, worker, until, load, make, traced }
}

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

describe.skipIf(!Bun.which("python3"))("the worker for NVIDIA cards", () => {
  test("makes a picture, reports its real size, and leaves nothing running", async () => {
    const app = await start()
    expect(await app.until("ready")).toMatchObject({ families: ["flux2", "flux3"] })
    await app.load()
    app.make("a", "a fox")
    expect(await app.until("done")).toMatchObject({ id: "a", seed: 7, width: 512, height: 384 })
    expect((await readFile(`${app.root}/a.png`)).subarray(1, 4).toString()).toBe("PNG")
    const [{ args, pid }, { body }] = await app.traced()
    expect(args).toContain(path.join(app.model, "vae", "weights.gguf"))
    expect(args!.join(" ")).toContain("--listen-ip 127.0.0.1")
    expect(body).toMatchObject({ prompt: "a fox", embed_image_metadata: false, sample_params: { sample_steps: 4 } })
    await app.worker.stop(5_000)
    expect(alive(pid!)).toBe(false)
  })

  test("a job is stopped when asked, a failed one says why, and the next one still works", async () => {
    const app = await start()
    await app.load()
    app.make("a", "slow")
    await app.until("progress")
    app.worker.send({ cmd: "cancel", id: "a" })
    expect(await app.until("cancelled")).toMatchObject({ id: "a" })
    app.make("b", "bad")
    expect(await app.until("error")).toMatchObject({ id: "b", message: expect.stringContaining("out of memory") })
    app.make("c", "a fox")
    expect(await app.until("done")).toMatchObject({ id: "c" })
  })

  test("ended from outside, it takes the engine with it", async () => {
    const app = await start()
    await app.load()
    const [{ pid }] = await app.traced()
    await app.worker.kill()
    await Bun.sleep(200)
    expect(alive(pid!)).toBe(false)
  })

  test("a folder with a part missing is refused by name", async () => {
    const app = await start()
    await rm(path.join(app.model, "vae"), { recursive: true })
    app.worker.send({ cmd: "load", model_path: app.model, variant: "flux2-klein-4b", kind: "text" })
    expect(await app.until("error")).toMatchObject({ message: expect.stringContaining("vae") })
  })
})
