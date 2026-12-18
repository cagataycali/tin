// Files for Tin programs (std readFile/writeFile/readBytes/writeBytes/exists/isDir/listDir).
//
// The runtime asks a FsHost; without one (a browser) every call answers FS_UNAVAILABLE. The error
// words are the same on every host (Node here, wasi-shim/src/fs.rs for WASI, src/native/tinhost.c):
// they come from fsErrorText, keyed by the POSIX error name, so a program prints the same thing
// under `tin run`, wasmtime and as a native binary.

import type { SqliteHost } from './sqlite-host.ts'

export interface FsHost {
  read(path: string): Uint8Array
  write(path: string, data: Uint8Array): void
  list(path: string): string[]
  /** 0 nothing there, 1 a file (or anything not a directory), 2 a directory */
  stat(path: string): number
  /** The path made absolute with its links resolved (a grants check, src/grants.ts); absent: the check normalizes the path as written. */
  real?(path: string): string
  /** stat that follows links: kind ('f' file, 'd' directory, 'o' other), size in bytes, mtime in unix ms. Throws Error(why). */
  info?(path: string): { kind: 'f' | 'd' | 'o'; size: number; mtimeMs: number; link: boolean }
  /** 1 mkdir(a), 2 remove(a) (a file, a link itself, or an empty directory), 3 rename(a, b), 4 append b's bytes to a. Throws Error(why). */
  change?(op: number, a: string, b: string | Uint8Array): void
  /**
   * Run a program (std exec / execInherit): cmd found on PATH unless it has a '/', args as given (no shell).
   * inherit: the child uses this process's stdin, stdout and stderr (stdout/stderr come back empty).
   * Throws Error(message) when it cannot start; a program that starts and fails is a status.
   * ceiling: main's grants (meta.ceiling, src/grants.ts): where the OS can hold a program to them (macOS), it starts held.
   */
  exec?(cmd: string, args: string[], inherit: boolean, opts?: ExecOptions, ceiling?: string[][]): { status: number; stdout: Uint8Array; stderr: Uint8Array }
  /** SQLite (std/sqlite), src/sqlite-host.ts; absent in a browser */
  sqlite?: SqliteHost
  /** Start a program and return at once (std Command.start). Throws Error(message) when it cannot start. */
  spawn?(cmd: string, args: string[], opts: ExecOptions, ceiling?: string[][]): Promise<ProcHandle>
}

/** A running program (std Command.start): its stdin, stdout and stderr are pipes. */
export interface ProcHandle {
  /** 1 a chunk of stdout, 2 a chunk of stderr, 3 a line of stdout (without its \n): null at the end */
  read(what: 1 | 2 | 3): Promise<Uint8Array | null>
  /** undefined, or why (it closed its stdin) */
  write(data: Uint8Array): Promise<string | undefined>
  closeStdin(): void
  /** its exit status (128 + the signal when one stopped it) */
  wait(): Promise<number>
  kill(): void
}

/** std command(): cwd ('' = this process's), env on top of this process's (or alone when clear), stdin bytes, timeout ms (0 = none) */
export interface ExecOptions {
  cwd: string
  env: [string, string][]
  clear: boolean
  stdin?: Uint8Array
  timeoutMs: number
}

/** exec() where no programs can be run (a browser, WASI): the same words on every such host. */
export const EXEC_UNAVAILABLE = 'running programs is not available here: run it with tin run or build it --native'

export const FS_UNAVAILABLE = 'files are not available here (a browser has no file system): run it with tin run, wasmtime --dir, or build it --native'

/** The reason a file call failed, the same text on every host. `code` is the POSIX error name. */
export function fsErrorText(code: string, path: string): string {
  switch (code) {
    case 'ENOENT': return `${path}: no such file or directory`
    case 'EISDIR': return `${path}: is a directory`
    case 'ENOTDIR': return `${path}: not a directory`
    case 'EACCES':
    case 'EPERM': return `${path}: permission denied`
    // WASI: under no directory the runner gave (wasmtime --dir)
    case 'ENOTCAPABLE': return `${path}: permission denied (not under a directory given with --dir)`
    case 'EEXIST': return `${path}: already exists`
    case 'ENOSPC': return `${path}: no space left on the device`
    case 'EROFS': return `${path}: read-only file system`
    case 'ENAMETOOLONG': return `${path}: name too long`
    case 'ELOOP': return `${path}: too many symbolic links`
    case 'EINVAL': return `${path}: invalid path`
    case 'ENOTEMPTY': return `${path}: directory not empty`
    case 'EXDEV': return `${path}: on another file system`
    // the same on every host (wasi-shim/src/fs.rs, src/native/tinhost.c)
    default: return `${path}: I/O error`
  }
}

/** A path Tin refuses before asking the OS: empty, or with a NUL byte. */
export function badPath(path: string): string | undefined {
  if (path.length === 0) return 'empty path'
  if (path.includes('\0')) return `${JSON.stringify(path)}: invalid path`
  return undefined
}
