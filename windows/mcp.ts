// Bunker's tools for Claude Code: hands reading, research and small questions to the models on this computer.
//
//   claude mcp add --scope user bunker -- node D:\Bunker\bunker\windows\mcp.ts
//
// It speaks the Model Context Protocol over stdin and stdout and needs only Node 24. The tools read files and never
// change any. File contents go to Bunker on this computer; only the finished text goes back to Claude.

import { execFile } from "node:child_process"
import { readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"

const BUNKER = "http://127.0.0.1:4096"
const DISTRO = process.env.BUNKER_DISTRO ?? "Bunker"
/** How long one call waits before it hands back the id of a run that is still going. */
const PATIENCE = 50_000
/** Characters in one part. A small model takes better notes on a few pages than on a whole book. */
const PART = 6_000
const PARTS = 300
/** The longest text, in characters, that is read in one go to answer a question. Longer text is read in parts. */
const WHOLE = 240_000
/** Characters in a token of dense text. Prose has more, so what is allowed by this fits the model. */
const DENSE = 2.5
const WHOLE_REPLY = 2000
const FILE_BYTES = 4 * 1024 * 1024
const DEPTH = 6
const FOLDERS_SKIPPED = new Set(["node_modules", "dist", "build", "target", "__pycache__"])
/** Files that usually hold passwords or keys. */
const SECRET = /^(\.env.*|\.npmrc|\.netrc|\.pgpass|id_[a-z0-9]+|credentials(\.json)?|.*\.(pem|key|pfx|p12|kdbx|ppk))$/i
/** The longest text Bunker's map-reduce writes at the end, in tokens. One that long was cut off. */
const SUMMARY_TOKENS = 800
const NOTHING = /^\W*nothing relevant\W*$/i

type Agent = { role: string; status: string; output?: string; completionTokens: number }
type Run = {
  id: string
  template: string
  model: string
  status: string
  stages: { name: string; agents: Agent[] }[]
  result?: { text: string }
  error?: string
  createdAt: number
  finishedAt?: number
}
type Model = { id: string; name: string; role: string; engine: string; small: boolean; shape: { contextTokens: number } }
type Part = { id: string; text: string }
type Input = Record<string, unknown>

/** Something to tell Claude in plain words, in place of a result. */
class Refusal extends Error {}
const refuse = (message: string): never => {
  throw new Refusal(message)
}

// ---- Bunker ----

const OFF =
  "Bunker is off, so nothing was handed over. Do this yourself. The user can turn Bunker on from its icon in the " +
  "system tray; do not turn it on for them."

const secret: { password?: Promise<string> } = {}

/** Read when it is first needed and kept in memory only. Asked for only once Bunker answers: WSL would start it. */
const password = () =>
  (secret.password ??= new Promise((resolve, reject) =>
    execFile(
      "wsl.exe",
      ["-d", DISTRO, "--exec", "cat", "/home/bunker/Bunker/data/state/dev-password"],
      { windowsHide: true },
      (error, stdout) => (error ? reject(new Refusal("Bunker's password could not be read.")) : resolve(stdout.trim())),
    ),
  ))

async function bunker<T>(method: string, route: string, body?: unknown, again = true): Promise<T> {
  await fetch(`${BUNKER}/api/info`, { signal: AbortSignal.timeout(5000) }).catch(() => refuse(OFF))
  const response = await fetch(`${BUNKER}/api/bunker${route}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${await password()}`).toString("base64")}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => refuse("Bunker stopped answering."))
  if (response.status === 401 && again) {
    secret.password = undefined
    return bunker(method, route, body, false)
  }
  const reply = (await response.json().catch(() => ({}))) as T & { message?: string; error?: { message?: string } }
  if (response.ok) return reply
  return refuse(`Bunker refused: ${reply.error?.message ?? reply.message ?? `error ${response.status}`}`)
}

/** The model in memory, so that a chat the user is having is not thrown out for this; otherwise a small, fast one. */
async function chooseModel() {
  const { state } = await bunker<{ state: { loaded?: { id: string } } }>("GET", "/engines")
  const models = (await bunker<Model[]>("GET", "/models")).filter(
    (model) => model.role === "chat" && model.engine !== "none",
  )
  return (
    models.find((model) => model.id === state.loaded?.id) ??
    models.find((model) => model.small) ??
    models[0] ??
    refuse("Bunker has no chat model installed.")
  )
}

// ---- Files ----

async function filesIn(folder: string, depth: number, skipped: string[]): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
  const found = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(folder, entry.name)
      if (entry.isFile()) return [full]
      // Links are not followed: they can lead out of the folder that was asked for.
      if (!entry.isDirectory() || entry.name.startsWith(".") || FOLDERS_SKIPPED.has(entry.name)) return []
      if (depth > 1) return filesIn(full, depth - 1, skipped)
      skipped.push(`${full} (too deep)`)
      return []
    }),
  )
  return found.flat()
}

/** The deepest folder that holds every file. */
const commonFolder = (files: string[]) =>
  files
    .map((file) => path.dirname(file).split(path.sep))
    .reduce((a, b) => a.filter((_, index) => a.slice(0, index + 1).every((part, at) => part === b[at])))
    .join(path.sep) + path.sep

/** One file's text in parts that end at a line, each named after the lines it holds, so a note can be checked. */
function partsOf(name: string, text: string) {
  const parts: Part[] = []
  const open = { from: 1, lines: [] as string[], size: 0 }
  const close = (last: number) => {
    const body = open.lines.join("\n")
    if (body.trim() !== "") parts.push({ id: `${name}:${open.from}-${last}`, text: body })
    open.lines = []
    open.size = 0
  }
  text
    .trimEnd()
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (open.size > 0 && open.size + line.length > PART) close(index)
      if (open.lines.length === 0) open.from = index + 1
      open.lines.push(line)
      open.size += line.length + 1
    })
  close(open.from + open.lines.length - 1)
  return parts
}

async function readParts(paths: string[]) {
  const skipped: string[] = []
  const wrong = paths.filter((item) => !path.isAbsolute(item))
  if (wrong.length > 0) refuse(`Give full paths. Not a full path: ${wrong.join(", ")}`)
  const files = (
    await Promise.all(
      paths.map(async (item) => {
        const info = await stat(item).catch(() => refuse(`There is nothing at ${item}.`))
        return info.isDirectory() ? filesIn(path.resolve(item), DEPTH, skipped) : [path.resolve(item)]
      }),
    )
  ).flat()
  const unique = [...new Set(files)].toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  if (unique.length === 0) refuse("There are no files there.")
  const root = commonFolder(unique)
  const read = await Promise.all(
    unique.map(async (file) => {
      if (SECRET.test(path.basename(file))) return void skipped.push(`${file} (may hold a password or key)`)
      const info = await stat(file).catch(() => undefined)
      if (!info || info.size === 0) return void skipped.push(`${file} (empty or unreadable)`)
      if (info.size > FILE_BYTES) return void skipped.push(`${file} (over 4 MB)`)
      const bytes = await readFile(file).catch(() => undefined)
      if (!bytes) return void skipped.push(`${file} (unreadable)`)
      // A zero byte near the start is the usual sign of a file that is not text.
      if (bytes.subarray(0, 8192).includes(0)) return void skipped.push(`${file} (not a text file)`)
      const name = path.relative(root, file).replaceAll("\\", "/").replace(/[[\]]/g, "_")
      return partsOf(name, bytes.toString("utf8"))
    }),
  )
  return { root, parts: read.flatMap((parts) => parts ?? []), skipped }
}

// ---- Runs ----

/** What a run's result still needs when it is collected later: facts that Bunker does not keep. */
const handed = new Map<string, { notes: boolean; about: string }>()

const list = (names: string[]) =>
  names.slice(0, 30).join(", ") + (names.length > 30 ? ` and ${names.length - 30} more` : "")

const seconds = (run: Run) => Math.round(((run.finishedAt ?? Date.now()) - run.createdAt) / 1000)

function report(run: Run) {
  const extra = handed.get(run.id)
  const agents = run.stages.flatMap((stage) => stage.agents)
  if (run.status === "failed" || run.status === "cancelled")
    return `Bunker's run ${run.id} ${run.status === "failed" ? "failed" : "stopped"}: ${run.error ?? "no reason given"}`
  if (run.status !== "done") {
    const done = agents.filter((agent) => agent.status === "done").length
    return (
      `Still running after ${seconds(run)} seconds (${done} of about ${agents.length} steps done). ` +
      `Carry on with other work and collect it with bunker_result, id "${run.id}".`
    )
  }
  const mapped = run.template === "mapReduce" ? (run.stages.find((stage) => stage.name === "map")?.agents ?? []) : []
  const part = (agent: Agent) => agent.role.replace(/^(map|second look): /, "")
  const firsts = mapped.filter((agent) => agent.role.startsWith("map: "))
  const failed = firsts.filter((agent) => agent.status !== "done").map(part)
  // A part that seemed empty is read twice, and either reading may hold its note.
  const found = mapped.filter((agent) => agent.output && !NOTHING.test(agent.output.trim()))
  const named = new Set([...found.map(part), ...failed])
  const empty = firsts.map(part).filter((name) => !named.has(name))
  const notes = firsts.flatMap((agent) =>
    found.filter((other) => part(other) === part(agent)).map((other) => `[${part(other)}]\n${other.output?.trim()}`),
  )
  const cut =
    !extra?.notes &&
    run.template === "mapReduce" &&
    (run.stages.at(-1)?.agents ?? []).some((agent) => agent.completionTokens >= SUMMARY_TOKENS)
  const text = extra?.notes
    ? notes.join("\n\n") || "Nothing relevant was found in any part."
    : // Pictures and diagrams are drawn by Bunker's own pages and say nothing here.
      (run.result?.text ?? "").replace(
        /(## How the question was split\s+)?```(pictures|mermaid)\n[\s\S]*?\n```\s*/g,
        "",
      )
  return [
    text,
    "---",
    `Written by a small local model (${path.posix.basename(run.model)}) in ${seconds(run)} seconds. ` +
      "It can miss or misread things: check what matters against the source.",
    ...(cut ? ['CUT OFF at its length limit, so the end is missing. Ask again with result "notes".'] : []),
    ...(firsts.length > 0 ? [`Read ${firsts.length - failed.length} of ${firsts.length} parts.`] : []),
    ...(empty.length > 0 ? [`Found nothing in: ${list(empty)}`] : []),
    ...(failed.length > 0 ? [`NOT READ, the model failed on them: ${list(failed)}`] : []),
    ...(extra?.about ? [extra.about] : []),
  ].join("\n")
}

async function collect(id: string) {
  const until = Date.now() + PATIENCE
  const look = async (): Promise<Run> => {
    const run = await bunker<Run>("GET", `/swarms/run?id=${encodeURIComponent(id)}`)
    if (!["queued", "running"].includes(run.status) || Date.now() > until) return run
    await new Promise((resolve) => setTimeout(resolve, 700))
    return look()
  }
  return report(await look())
}

async function start(template: string, input: Input, title: string, extra: { notes: boolean; about: string }) {
  const model = await chooseModel()
  const run = await bunker<Run>("POST", "/swarms", {
    template,
    input,
    model: model.id,
    title: `From Claude: ${title.replace(/\s+/g, " ").slice(0, 60)}`,
  })
  handed.set(run.id, extra)
  return collect(run.id)
}

// ---- Tools ----

/** Readings of a whole text by id, so that one that takes long can be collected later. */
const readings = new Map<string, Promise<string>>()

const fileOf = (part: Part) => part.id.replace(/:\d+-\d+$/, "")

const wholePrompt = (parts: Part[], instruction: string) =>
  [
    ...parts.map((part, index) =>
      index > 0 && fileOf(parts[index - 1]) === fileOf(part) ? part.text : `=== File: ${fileOf(part)}\n${part.text}`,
    ),
    "===",
    `Follow this instruction using only the files above. Write at most 350 words.\n\n${instruction}`,
    "However short the answers are, end each one with the few words of the files that state it, in double quotes: at " +
      "most 12 words in a row, copied exactly, none skipped. If the files do not say something that is asked, say so " +
      "and quote nothing.",
  ].join("\n\n")

/** Text without the marks and line breaks that a model leaves out when it copies. */
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[*_`"“”'’|]+/g, "")
    .replace(/\s+/g, " ")
    .trim()

/** Writes after each quote where it stands. Looked up here, because a small model makes line numbers up. */
function placeQuotes(reply: string, parts: Part[]) {
  const texts = parts.map((part) => plain(part.text))
  return reply.replace(/["“]([^"“”\n]{8,300})["”]/g, (quoted, words: string) => {
    const wanted = plain(words).replace(/[.,;:]$/, "")
    const part = parts[texts.findIndex((text) => text.includes(wanted))]
    if (!part) return `${quoted} [not in the text word for word]`
    const lines = part.text.split("\n")
    const last = lines.findIndex((_, index) => plain(lines.slice(0, index + 1).join(" ")).includes(wanted))
    const place = `${fileOf(part)}:${Number(/:(\d+)-\d+$/.exec(part.id)?.[1]) + last}`
    const times = texts.reduce((sum, text) => sum + text.split(wanted).length - 1, 0)
    return times > 1 ? `${quoted} [in ${times} places, first ${place}]` : `${quoted} [${place}]`
  })
}

/**
 * Answers from the whole text in one request, which finds more than merged notes do. The text comes first in the
 * prompt, so that the engine still has it in memory for a second question. `split` takes over when the model fails.
 */
async function readWhole(
  model: Model,
  parts: Part[],
  prompt: string,
  about: string,
  split: () => Promise<string>,
) {
  const started = Date.now()
  const id = `whole-${crypto.randomUUID()}`
  const reading = bunker<{ text: string; cut: boolean }>("POST", "/ask", {
    prompt,
    maxTokens: WHOLE_REPLY,
    model: model.id,
  }).then(
    (reply) =>
      [
        placeQuotes(reply.text.trim(), parts),
        "---",
        `Written by a small local model (${path.posix.basename(model.id)}) in ` +
          `${Math.round((Date.now() - started) / 1000)} seconds. ` +
          "It can miss or misread things: check what matters against the source.",
        ...(reply.cut ? ["CUT OFF at its length limit, so the end is missing. Ask for less at once."] : []),
        "Read the whole text in one go. Lines in square brackets were looked up from the quotes.",
        about,
      ].join("\n"),
    split,
  )
  // Nobody may be waiting when it fails; collecting it still reports the failure.
  reading.catch(() => undefined)
  readings.set(id, reading)
  return collectWhole(id, reading)
}

const collectWhole = (id: string, reading: Promise<string>) =>
  Promise.race([
    reading,
    new Promise<string>((resolve) =>
      setTimeout(
        () => resolve(`Still reading. Carry on with other work and collect it with bunker_result, id "${id}".`),
        PATIENCE,
      ),
    ),
  ])

const words = (input: Input, name: string) => {
  const value = input[name]
  return typeof value === "string" && value.trim() !== "" ? value : refuse(`"${name}" is missing.`)
}

const tools = [
  {
    name: "bunker_digest",
    title: "Digest files with a local model",
    description:
      "Has a small model on this computer read text files or folders and report on them, so that you do not have to " +
      "read them yourself. Use it for a lot of text and a simple instruction: summarise long documents or logs, pull " +
      "out facts, names, numbers or errors, find which files mention something. Do not use it for a file you will " +
      "edit, for short files, or for questions that need judgement or an understanding of the whole: read those " +
      "yourself. Each finding names its file and lines, so you can check it. Up to about 1.5 MB of text; other file " +
      "types, and files that may hold keys, are left out and listed.",
    inputSchema: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Full paths of files or folders.",
        },
        instruction: {
          type: "string",
          description: "What to look for, specific and complete: the model knows nothing of your conversation.",
        },
        result: {
          type: "string",
          enum: ["summary", "notes"],
          description:
            "summary (default): one short text, for questions. Text that fits the model is read in one go, which is " +
            "up to about 150,000 to 240,000 characters; longer text is read in parts, which finds less. notes: every " +
            "part is read on its own and all that was found comes back, for when nothing may be left out.",
        },
      },
      required: ["paths", "instruction"],
    },
    async run(input: Input) {
      const instruction = words(input, "instruction")
      const paths = Array.isArray(input.paths) ? input.paths.filter((item) => typeof item === "string") : []
      if (paths.length === 0) refuse('"paths" is missing.')
      const { root, parts, skipped } = await readParts(paths)
      const left = skipped.length > 0 ? `Left out: ${skipped.slice(0, 20).join("; ")}` : ""
      const more = skipped.length > 20 ? ` and ${skipped.length - 20} more` : ""
      if (parts.length === 0) refuse(`There is no text to read there. ${left}${more}`)
      if (parts.length > PARTS)
        refuse(`That is ${parts.length} parts of text and one digest takes ${PARTS}. Choose fewer files or folders.`)
      const about = `File names are relative to ${root}${left ? `\n${left}${more}` : ""}`
      const notes = input.result === "notes"
      const split = () =>
        start(
          "mapReduce",
          { items: parts, map: instruction, reduce: `${instruction}\n\nWrite at most 350 words.` },
          instruction,
          { notes, about },
        )
      if (notes) return split()
      const model = await chooseModel()
      const prompt = wholePrompt(parts, instruction)
      const room = Math.min(WHOLE, (model.shape.contextTokens - WHOLE_REPLY) * DENSE)
      return prompt.length > room ? split() : readWhole(model, parts, prompt, about, split)
    },
  },
  {
    name: "bunker_research",
    title: "Research on the web with a local model",
    description:
      "Has a small model on this computer search the web, read the pages it finds and write a report that lists its " +
      "sources. Use it for a first look at a broad question while you do other work. Do not use it for one quick " +
      "fact, or where being wrong would matter: open the sources for that. The question's words go to a search " +
      "engine, so leave out private details.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, complete in itself." },
        pages: { type: "integer", minimum: 3, maximum: 16, description: "How many pages to read. Default 8." },
      },
      required: ["question"],
    },
    async run(input: Input) {
      const question = words(input, "question")
      const pages = typeof input.pages === "number" ? { pages: input.pages } : {}
      return start("webResearch", { question, ...pages }, question, { notes: false, about: "" })
    },
  },
  {
    name: "bunker_ask",
    title: "Ask a local model",
    description:
      "Sends one self-contained request to a small model on this computer and returns its reply. It has no tools, no " +
      "files and none of your conversation. Use it for simple text work on something you already have and would " +
      "rather not write out yourself, such as rewording, sorting into groups or a rough draft. Not for facts, code " +
      "or reasoning: you are better at those.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The whole request, with any text it is about." },
        maxTokens: { type: "integer", minimum: 50, maximum: 4000, description: "Longest reply. Default 1000." },
      },
      required: ["prompt"],
    },
    async run(input: Input) {
      const model = await chooseModel()
      const reply = await bunker<{ text: string; cut: boolean }>("POST", "/ask", {
        prompt: words(input, "prompt"),
        maxTokens: input.maxTokens,
        model: model.id,
      })
      const cut = reply.cut ? " The reply reached its length limit and is cut off." : ""
      return `${reply.text.trim()}\n---\nWritten by a small local model (${model.name}).${cut}`
    },
  },
  {
    name: "bunker_result",
    title: "Collect a Bunker run",
    description:
      "Waits up to 50 seconds for a digest or research run that was still going, and returns it. Can stop it.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The id the earlier call gave." },
        cancel: { type: "boolean", description: "Stop the run instead of waiting for it." },
      },
      required: ["id"],
    },
    async run(input: Input) {
      const id = words(input, "id")
      const reading = readings.get(id)
      if (reading && input.cancel === true) refuse("This reading cannot be stopped. It ends by itself.")
      if (reading) return collectWhole(id, reading)
      if (input.cancel === true) await bunker("POST", "/swarms/cancel", { id })
      return collect(id)
    },
  },
]

const INSTRUCTIONS = [
  "Bunker runs small language models on this computer. Handing work to it costs none of your context: you get back",
  "only the finished text. It is good at reading a lot and reporting simple things, and much weaker than you at",
  "reasoning and code. Consider bunker_digest when you would otherwise read more than about 30,000 characters just",
  "to find or summarise something, and bunker_research for background on a broad question. Tell the user when a",
  "finding comes from Bunker, and check anything that matters. The graphics card does one thing at a time, so do not",
  "start several runs at once.",
].join(" ")

// ---- Model Context Protocol ----

type Message = { id?: string | number; method?: string; params?: Input }

const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)

async function answer(method: string, params: Input) {
  if (method === "initialize")
    return {
      protocolVersion: params.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "bunker", title: "Bunker", version: "1.0.0" },
      instructions: INSTRUCTIONS,
    }
  if (method === "ping") return {}
  if (method === "tools/list")
    return {
      tools: tools.map(({ run: _, ...tool }) => ({
        ...tool,
        annotations: { readOnlyHint: true, openWorldHint: tool.name === "bunker_research" },
      })),
    }
  if (method !== "tools/call") return undefined
  const tool = tools.find((item) => item.name === params.name)
  const reply = await (
    tool ? tool.run((params.arguments ?? {}) as Input) : Promise.reject(new Refusal("No such tool."))
  )
    .then((text) => ({ text, isError: false }))
    .catch((cause: Error) => ({
      text: cause instanceof Refusal ? cause.message : `Bunker's tool broke: ${cause.message}`,
      isError: true,
    }))
  return { content: [{ type: "text", text: reply.text }], isError: reply.isError }
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    if (line.trim() === "") return
    const message = JSON.parse(line) as Message
    // Notices, such as "initialized", carry no id and get no answer.
    if (message.id === undefined || !message.method) return
    const method = message.method
    void answer(method, message.params ?? {}).then((result) =>
      send(
        result
          ? { id: message.id, result }
          : { id: message.id, error: { code: -32601, message: `Unknown method: ${method}` } },
      ),
    )
  })
  .on("close", () => process.exit(0))
