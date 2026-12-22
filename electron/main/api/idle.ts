import type { Socket } from 'node:net'

/** How many looks at the socket make up one idle bound. */
const LOOKS = 4

/**
 * Calls `onIdle` once `socket` has sent nothing for `idleMs` (up to a quarter
 * longer), and returns the way to stop watching. For a response being written:
 * under backpressure no more bytes are handed over, so a client that stopped
 * reading and a file that stopped arriving both read as quiet.
 *
 * Not `socket.setTimeout`: with a write pending, Node restarts that clock when
 * it fires, and it was measured dropping a stalled transfer at four times its
 * bound (2026-12-22). Looks are counted rather than timed, so a Mac waking from
 * sleep does not find every transfer overdue.
 */
export function watchIdle(socket: Socket, idleMs: number, onIdle: () => void): () => void {
  let sent = socket.bytesWritten
  let quiet = 0
  const timer = setInterval(() => {
    if (socket.bytesWritten !== sent) {
      sent = socket.bytesWritten
      quiet = 0
      return
    }
    quiet += 1
    if (quiet < LOOKS) return
    clearInterval(timer)
    onIdle()
  }, idleMs / LOOKS)
  return () => clearInterval(timer)
}
