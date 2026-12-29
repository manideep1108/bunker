// Small GGUF helper models (search vectors, reranking) beside the chat model, each in a llama.cpp of its own.
//
// On a Mac the MLX engine holds these together with the chat model in one program. llama.cpp serves one model per
// program, so here every helper is its own `llama-server`, started at its first request and stopped when idle.

import { freePort, launch, tail, waitHealthy, type Managed } from "./process"
import type { Driver, Endpoint, EngineState, ModelRef } from "./types"

export type HelperOptions = {
  readonly binary: string
  readonly logPath: string
  readonly startTimeoutMs?: number
}

const RERANKER = /rerank/i

/** The command line for one helper model. Exported for tests. */
export function helperArgs(input: { model: ModelRef; port: number; key: string }) {
  return [
    ...["--model", input.model.path, "--alias", input.model.id],
    ...["--host", "127.0.0.1", "--port", String(input.port), "--api-key", input.key, "--no-webui"],
    ...["--gpu-layers", "all", "--parallel", "1"],
    // A passage is read in one piece, so the batch has to hold the longest one whole.
    ...["--ctx-size", "4096", "--batch-size", "4096", "--ubatch-size", "4096"],
    RERANKER.test(input.model.id) ? "--reranking" : "--embeddings",
  ]
}

export function createLlamaHelpers(options: HelperOptions): Driver {
  const key = crypto.randomUUID()
  const running = new Map<string, { process: Managed; endpoint: Endpoint }>()
  const last: { error?: string } = {}

  async function drop(id: string) {
    const held = running.get(id)
    running.delete(id)
    await held?.process.stop()
  }

  return {
    kind: "llamacpp-helpers",
    formats: ["gguf"],
    helpersOnly: true,
    load: () => Promise.reject(new Error("This engine only runs helper models.")),
    unload: (model) => drop(model.id),
    async side(model, report) {
      const held = running.get(model.id)
      if (held?.process.alive()) return held.endpoint
      await drop(model.id)
      last.error = undefined
      const port = await freePort()
      report("Starting llama.cpp")
      const child = launch({
        command: [options.binary, ...helperArgs({ model, port, key })],
        logPath: options.logPath,
      })
      const ready = await waitHealthy({
        url: `http://127.0.0.1:${port}/health`,
        process: child,
        timeoutMs: options.startTimeoutMs ?? 120_000,
      })
      if (!ready.ok) {
        await child.stop()
        last.error = `${ready.reason}\n${await tail(options.logPath, 6)}`
        throw new Error(last.error)
      }
      const endpoint = {
        url: `http://127.0.0.1:${port}/v1`,
        model: model.id,
        headers: { authorization: `Bearer ${key}` },
      }
      running.set(model.id, { process: child, endpoint })
      return endpoint
    },
    sideUnload: (model) => drop(model.id),
    async stop() {
      await Promise.all([...running.keys()].map(drop))
    },
    /** Running only while every helper handed out still is, so one that died is asked for again and restarted. */
    state(): EngineState {
      const held = [...running.values()]
      const alive = held.length > 0 && held.every((item) => item.process.alive())
      return {
        kind: "llamacpp-helpers",
        status: alive ? "running" : last.error ? "failed" : "stopped",
        error: alive ? undefined : last.error,
        logPath: options.logPath,
      }
    },
  }
}
