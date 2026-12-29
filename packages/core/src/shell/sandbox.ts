export * as ShellSandbox from "./sandbox.js"

// Bunker: confines an agent's shell command with the system's sandbox (sandbox-exec on macOS, bubblewrap on Linux)
// and takes the server's own secrets out of its environment.
//
// The policy is a small JSON file that Bunker's hub writes, and rewrites when a setting changes. It is read for every
// command, so a change applies to the next one. The file is named by BUNKER_SANDBOX_FILE; without that variable
// commands run exactly as upstream runs them. A file that is named but cannot be read gives the strictest policy,
// so a broken setup fails closed.

import { existsSync, readFileSync, realpathSync } from "fs"
import path from "path"

export type Policy = {
  /** Run commands inside the sandbox. Off leaves only the environment cleaning. */
  readonly confine: boolean
  /** "local" lets commands reach this machine only. On Linux that is narrower still: only what the command starts. */
  readonly network: "all" | "local"
  /** Folders a command may write to besides its own folder and the temporary folders. */
  readonly write: readonly string[]
  /** Folders a command may neither read nor write, whatever else is allowed. */
  readonly hidden: readonly string[]
  /** Environment variables taken away before a command starts. */
  readonly env: readonly string[]
}

const SANDBOX_EXEC = "/usr/bin/sandbox-exec"
export const BWRAP = "/usr/bin/bwrap"

/** Variables that carry the server's own secrets or point tools at its private folders. */
export const SERVER_ONLY = [
  "OPENCODE_PASSWORD",
  "OPENCODE_SERVER_PASSWORD",
  "BUNKER_SANDBOX_FILE",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
] as const

const strict = (file: string): Policy => ({
  confine: true,
  network: "local",
  write: [],
  hidden: [path.dirname(file)],
  env: SERVER_ONLY,
})

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

/** The policy in force right now, or nothing when Bunker has not asked for one. */
export function load(file = process.env.BUNKER_SANDBOX_FILE): Policy | undefined {
  if (!file) return undefined
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    return {
      confine: raw.confine !== false,
      network: raw.network === "all" ? "all" : "local",
      write: strings(raw.write),
      hidden: [...new Set([path.dirname(file), ...strings(raw.hidden)])],
      env: [...new Set([...SERVER_ONLY, ...strings(raw.env)])],
    }
  } catch {
    return strict(file)
  }
}

/** A path as the sandbox sees it: symlinks followed as far as the path exists (`/tmp` is `/private/tmp`). */
export function real(target: string): string {
  const absolute = path.resolve(target)
  try {
    return realpathSync(absolute)
  } catch {
    const parent = path.dirname(absolute)
    return parent === absolute ? absolute : path.join(real(parent), path.basename(absolute))
  }
}

const quote = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
const subpaths = (folders: readonly string[]) => folders.map((folder) => `(subpath ${quote(real(folder))})`).join(" ")

/**
 * The sandbox rules for one command. Everything is allowed except: writing outside `roots`, the policy's own
 * extra folders and the temporary folders; touching a hidden folder; and, when the network is "local", reaching
 * anything but this Mac. Later rules win, so the hidden folders stay closed even inside a root.
 */
export function profile(policy: Policy, roots: readonly string[]) {
  const writable = [...new Set([...roots, ...policy.write, "/private/tmp", "/private/var/tmp", "/private/var/folders"])]
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${subpaths(writable)})`,
    // What a command line needs to write to: the null device, its own terminal and standard streams.
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/[0-9]+$"))',
    ...(policy.hidden.length > 0 ? [`(deny file-read* file-write* ${subpaths(policy.hidden)})`] : []),
    ...(policy.network === "local"
      ? [
          "(deny network*)",
          '(allow network-outbound (remote ip "localhost:*"))',
          '(allow network-inbound network-bind (local ip "localhost:*"))',
          // Name lookups and local services talk over sockets in the file system.
          "(allow network-outbound (remote unix-socket))",
          "(allow network-inbound network-bind (local unix-socket))",
        ]
      : []),
  ].join("\n")
}

/**
 * What every bubblewrap run here has in common. A process namespace of its own matters most: without it a command
 * could read the server's password from `/proc/<server>/environ`, and could outlive the command that started it.
 */
export const BWRAP_BASE = ["--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc"] as const

/** Arguments that make a folder unreadable. Only folders that exist can be covered, and only they need to be. */
export const covered = (folders: readonly string[]) =>
  folders
    .map(real)
    .filter((folder) => existsSync(folder))
    .flatMap((folder) => ["--perms", "0000", "--tmpfs", folder, "--remount-ro", folder])

/**
 * The same rules as `profile`, for Linux: the whole disk is there but read-only, `roots`, the policy's folders and
 * the temporary folders are writable, and hidden folders are covered. Later arguments win.
 *
 * `/run` and the WSL desktop folder are replaced by empty ones. They hold the sockets of services that start
 * programs for whoever asks (the user's systemd, Docker, the desktop), and a program started there is outside.
 */
export function bubblewrap(policy: Policy, roots: readonly string[]) {
  const writable = [...new Set(["/tmp", "/var/tmp", ...policy.write, ...roots].map(real))]
  return [
    ...BWRAP_BASE,
    ...(policy.network === "local" ? ["--unshare-net"] : []),
    ...["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run"],
    // Where name lookups are configured, on systems that keep it under /run.
    ...["--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve"],
    ...(existsSync("/mnt/wslg") ? ["--tmpfs", "/mnt/wslg"] : []),
    ...writable.flatMap((folder) => ["--bind-try", folder, folder]),
    ...(existsSync("/tmp/.X11-unix") ? ["--tmpfs", "/tmp/.X11-unix"] : []),
    ...covered(policy.hidden),
  ]
}

export type Wrapped = {
  /** The program to start: the sandbox, or the shell itself when nothing is confined. */
  readonly program: string
  readonly args: readonly string[]
  readonly env: Record<string, string | undefined>
}

/** What to actually start for a shell command, given the folders it may write to. */
export function wrap(input: {
  readonly shell: string
  readonly args: readonly string[]
  readonly env: Record<string, string | undefined>
  readonly roots: readonly string[]
  readonly policy?: Policy
  readonly platform?: NodeJS.Platform
}): Wrapped {
  const policy = input.policy ?? load()
  if (!policy) return { program: input.shell, args: input.args, env: input.env }
  const env = Object.fromEntries(Object.entries(input.env).filter(([name]) => !policy.env.includes(name)))
  const platform = input.platform ?? process.platform
  if (!policy.confine || (platform !== "darwin" && platform !== "linux"))
    return { program: input.shell, args: input.args, env }
  // Without bubblewrap installed the command fails to start: asked to confine, this never runs it unconfined.
  if (platform === "linux")
    return { program: BWRAP, args: [...bubblewrap(policy, input.roots), "--", input.shell, ...input.args], env }
  return {
    program: SANDBOX_EXEC,
    args: ["-p", profile(policy, input.roots), input.shell, ...input.args],
    env,
  }
}
