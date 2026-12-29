// Small helper models (search vectors, reranking, speech) beside the chat model, each in a program of its own.
//
// On a Mac the MLX engine holds these together with the chat model in one program. Elsewhere there is no such
// engine: llama.cpp serves one model per program, and the speech server is a program too. So every helper gets
// its own, started at its first request and stopped when idle.

import { freePort, launch, tail, waitHealthy, type Managed } from "./process"
import type { Driver, Endpoint, EngineState, ModelFormat, ModelRef } from "./types"

export type HelperInput = { readonly model: ModelRef; readonly port: number; readonly key: string }

export type HelpersOptions = {
  readonly kind: string
  readonly formats: readonly ModelFormat[]
  /** The command line for one model, with whatever it needs in its environment. */
  readonly command: (input: HelperInput) => {
    readonly command: readonly string[]
    readonly env?: Record<string, string>
  }
  readonly logPath: string
  readonly startTimeoutMs?: number
}

const RERANKER = /rerank/i

/** llama.cpp for one search model. */
export function llamaHelper(binary: string) {
  return (input: HelperInput) => ({
    command: [
      binary,
      ...["--model", input.model.path, "--alias", input.model.id],
      ...["--host", "127.0.0.1", "--port", String(input.port), "--api-key", input.key, "--no-webui"],
      ...["--gpu-layers", "all", "--parallel", "1"],
      // A passage is read in one piece, so the batch has to hold the longest one whole.
      ...["--ctx-size", "4096", "--batch-size", "4096", "--ubatch-size", "4096"],
      RERANKER.test(input.model.id) ? "--reranking" : "--embeddings",
    ],
  })
}

/** The speech server (`python/speech.py`) for one speech model. */
export function speechHelper(python: string, script: string) {
  return (input: HelperInput) => ({
    command: [
      python,
      script,
      ...["--port", String(input.port)],
      ...[/kokoro/i.test(input.model.path) ? "--speak" : "--listen", input.model.path],
    ],
    // Not on the command line, where any program on the machine could read it.
    env: { BUNKER_SPEECH_KEY: input.key },
  })
}

export function createHelpers(options: HelpersOptions): Driver {
  const key = crypto.randomUUID()
  const running = new Map<string, { process: Managed; endpoint: Endpoint }>()
  const last: { error?: string } = {}

  async function drop(id: string) {
    const held = running.get(id)
    running.delete(id)
    await held?.process.stop()
  }

  return {
    kind: options.kind,
    formats: options.formats,
    helpersOnly: true,
    load: () => Promise.reject(new Error("This engine only runs helper models.")),
    unload: (model) => drop(model.id),
    async side(model, report) {
      const held = running.get(model.id)
      if (held?.process.alive()) return held.endpoint
      await drop(model.id)
      last.error = undefined
      const port = await freePort()
      report("Starting the helper model")
      const child = launch({ ...options.command({ model, port, key }), logPath: options.logPath })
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
        kind: options.kind,
        status: alive ? "running" : last.error ? "failed" : "stopped",
        error: alive ? undefined : last.error,
        logPath: options.logPath,
      }
    },
  }
}
