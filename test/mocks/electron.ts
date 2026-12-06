import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { IPCResult } from '@shared/api.types'

// Minimal Electron surface for vitest runs (aliased in vitest.config.ts).
// Each worker process gets its own throwaway userData dir, so tests touch
// a real better-sqlite3 database without a real Electron app.
const userData = mkdtempSync(join(tmpdir(), 'musaeum-vitest-'))

export const app = {
  getPath: (name: string): string => (name === 'userData' ? userData : tmpdir()),
  setPath: (): void => undefined,
  whenReady: (): Promise<void> => Promise.resolve(),
  on: (): void => undefined,
  // Tests run from the repo root, so sidecar path resolution finds the real
  // sidecar/ dir — tool detection is then exercised, not stubbed. Note that
  // main-process code reads dev-vs-packaged from services/runtime.ts, not from
  // this field; it is here to keep the mock faithful to the real app surface.
  isPackaged: false,
  getAppPath: (): string => process.cwd()
}

/**
 * `ipcMain` records what `handle()` registers, so a case can drive the registered
 * closure — the real `handle()` envelope around whatever the handler composes —
 * instead of a service it was handed. Registration is a side effect of
 * `registerXHandlers()`, so a file that wants a clean slate calls
 * `clearIpcHandlers()` and registers again; a file that never invokes one pays
 * nothing. Each worker has its own copy of this module, so nothing leaks across
 * files.
 */
type IpcListener = (event: unknown, ...args: unknown[]) => unknown
const ipcHandlers = new Map<string, IpcListener>()

export const ipcMain = {
  handle: (channel: string, listener: IpcListener): void => {
    ipcHandlers.set(channel, listener)
  }
}

export function clearIpcHandlers(): void {
  ipcHandlers.clear()
}

export function ipcChannels(): string[] {
  return [...ipcHandlers.keys()].sort()
}

/** Invoke a registered channel as the renderer would, resolving to its `IPCResult` envelope. */
export async function invokeIpc<T = unknown>(
  channel: string,
  ...args: unknown[]
): Promise<IPCResult<T>> {
  const listener = ipcHandlers.get(channel)
  if (!listener) throw new Error(`No handler registered for ${channel}`)
  return (await listener({}, ...args)) as IPCResult<T>
}

// Native dialogs are loud rather than absent: a test that reaches one without
// `vi.spyOn(dialog, 'showOpenDialog')` fails at the call instead of hanging or
// reading `undefined`.
const noDialog = (name: string) => (): never => {
  throw new Error(`dialog.${name} is not available under vitest — spy on it in the case`)
}
export const dialog = {
  showOpenDialog: noDialog('showOpenDialog'),
  showMessageBox: noDialog('showMessageBox')
}
export const shell = {}
export const net = {}
export const protocol = {
  registerSchemesAsPrivileged: (): void => undefined,
  handle: (): void => undefined
}
// Main-process modules that touch `nativeTheme` (electron/main/index.ts sets
// `themeSource` from the stored theme) must stay importable under vitest, so the
// mock carries it. Assignable and inert: nothing in the suite reads it back —
// the wiring that writes it is decided by the source walk in
// services/theme/store.test.ts, not here (AC5.5's A25 residual).
export const nativeTheme = { themeSource: 'dark' }
/**
 * The device-cover codec is the one place in the main process that needs
 * Chromium's image codecs, and `npm test` has no Chromium. A table reaching
 * `nativeImage` here would write no cover and report success, so it is loud
 * instead: a test that forgets `setCoverEncoderForTests()` fails at the call
 * rather than asserting an entry that never appeared. The real codec is decided
 * by `scripts/device-cover-probe.ts`, under a real Electron.
 */
export const nativeImage = {
  createFromPath: (): never => {
    throw new Error(
      'nativeImage is not available under vitest — inject the codec with setCoverEncoderForTests()'
    )
  }
}
export class BrowserWindow {}
