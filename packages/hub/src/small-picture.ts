// A small JPEG of a picture: `sips` on a Mac, which has it built in, and ImageMagick elsewhere.

import { open } from "node:fs/promises"

/** The first bytes of the kinds of picture that are read, and ImageMagick's name for each. */
const KINDS: readonly (readonly [string, RegExp])[] = [
  ["png", /^\x89PNG/],
  ["jpeg", /^\xff\xd8\xff/],
  ["gif", /^GIF8/],
  ["webp", /^RIFF[^]{4}WEBP/],
]

/**
 * ImageMagick chooses how to read a file by looking at it, and some of the formats it knows are programs. Pictures
 * come from the web, so it is told which of four plain formats a file is, and anything else is left alone.
 */
async function kindOf(file: string) {
  const handle = await open(file, "r")
  const head = Buffer.alloc(12)
  await handle.read(head, 0, 12, 0).finally(() => handle.close())
  const text = head.toString("latin1")
  return KINDS.find(([, start]) => start.test(text))?.[0]
}

async function command(from: string, to: string, side: number, quality: number) {
  if (Bun.which("sips"))
    return [
      "sips",
      "-Z",
      String(side),
      "-s",
      "format",
      "jpeg",
      "-s",
      "formatOptions",
      String(quality),
      from,
      "--out",
      to,
    ]
  if (!Bun.which("convert")) return undefined
  const kind = await kindOf(from).catch(() => undefined)
  if (!kind) return undefined
  return [
    "convert",
    ...["-limit", "memory", "512MiB", "-limit", "map", "512MiB", "-limit", "time", "20"],
    `${kind}:${from}[0]`,
    ...["-auto-orient", "-resize", `${side}x${side}>`, "-background", "white", "-flatten", "-strip"],
    ...["-quality", String(quality), `jpeg:${to}`],
  ]
}

/** Writes a JPEG no wider or higher than `side` at `to`. False when no tool here can read the picture. */
export async function smallPicture(from: string, to: string, side: number, quality: number) {
  const line = await command(from, to, side, quality)
  if (!line) return false
  const made = Bun.spawn(line, { stdout: "ignore", stderr: "ignore", timeout: 30_000 })
  return (await made.exited.catch(() => 1)) === 0
}
