import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createHelpers, llamaHelper, speechHelper } from "../src/helpers"
import type { ModelRef } from "../src/types"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

const model = (id: string, format: ModelRef["format"] = "gguf"): ModelRef => ({
  id,
  format,
  path: `/models/${id}`,
  bytes: 1,
})

/** A server that answers /health and says which model it was started for, and with which key. */
const SERVER = `
const [port, name] = process.argv.slice(1)
Bun.serve({ port: Number(port), hostname: "127.0.0.1", fetch: (request) =>
  new URL(request.url).pathname === "/health" ? new Response("ok")
    : new Response(name + " " + (request.headers.get("authorization") === "Bearer " + process.env.KEY)) })
`

async function helpers(script = SERVER) {
  const folder = await mkdtemp(path.join(tmpdir(), "bunker-helpers-"))
  const driver = createHelpers({
    kind: "test",
    formats: ["gguf"],
    logPath: path.join(folder, "helpers.log"),
    startTimeoutMs: 10_000,
    command: (input) => ({
      command: [process.execPath, "-e", script, String(input.port), input.model.id],
      env: { KEY: input.key },
    }),
  })
  cleanup.push(
    () => rm(folder, { recursive: true, force: true }),
    () => driver.stop(),
  )
  const side = (id: string) => driver.side!(model(id), () => undefined)
  return { driver, side }
}

describe("command lines", () => {
  test("a reranker and an embedding model are started for what they do", () => {
    const line = (id: string) => llamaHelper("/bin/llama-server")({ model: model(id), port: 5000, key: "k" }).command
    expect(line("gguf/ggml-org/Qwen3-Reranker-0.6B")).toContain("--reranking")
    expect(line("gguf/ggml-org/embeddinggemma-2")).toContain("--embeddings")
    expect(line("a").join(" ")).toContain("--host 127.0.0.1 --port 5000")
  })

  test("the speech server gets the folder under its job, and its key out of sight", () => {
    const start = speechHelper("/python", "/speech.py")
    const speak = start({ model: model("other/x/kokoro-82m-onnx", "speech"), port: 5000, key: "secret" })
    const listen = start({ model: model("other/x/parakeet-onnx", "speech"), port: 5000, key: "secret" })
    expect(speak.command.slice(-2)).toEqual(["--speak", "/models/other/x/kokoro-82m-onnx"])
    expect(listen.command.slice(-2)).toEqual(["--listen", "/models/other/x/parakeet-onnx"])
    expect(speak.command.join(" ")).not.toContain("secret")
    expect(speak.env).toEqual({ BUNKER_SPEECH_KEY: "secret" })
  })
})

describe("helper programs", () => {
  test("each model has a program of its own, reused until it is freed", async () => {
    const { driver, side } = await helpers()
    const [one, two] = [await side("one"), await side("two")]
    expect(one.url).not.toBe(two.url)
    expect((await side("one")).url).toBe(one.url)
    expect(await (await fetch(one.url, { headers: one.headers })).text()).toBe("one true")
    expect(driver.state().status).toBe("running")
    await driver.sideUnload!(model("one"))
    expect(await fetch(one.url).catch(() => "gone")).toBe("gone")
    expect(await (await fetch(two.url, { headers: two.headers })).text()).toBe("two true")
    await driver.stop()
    expect(driver.state().status).toBe("stopped")
  })

  test("a program that ends at once is an error with the end of its log", async () => {
    const { driver, side } = await helpers(`console.error("no such file"); process.exit(3)`)
    expect(await side("one").catch((cause: Error) => cause.message)).toContain("no such file")
    expect(driver.state().status).toBe("failed")
  })
})
