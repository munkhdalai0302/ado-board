// The few Node built-ins the worker uses (no @types/node or node_modules in this plugin).
declare namespace NodeJS {
  type ProcessEnv = Record<string, string | undefined>
}
declare const process: { env: NodeJS.ProcessEnv }

declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; windowsHide?: boolean },
    callback: (error: (Error & { code?: number | string }) | null, stdout: string, stderr: string) => void
  ): unknown
}
declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, data: string, encoding: 'utf8'): void
  export function mkdirSync(path: string, options: { recursive: true }): unknown
  export function existsSync(path: string): boolean
}
declare module 'node:os' {
  export function homedir(): string
}
declare module 'node:path' {
  export function join(...parts: string[]): string
}
