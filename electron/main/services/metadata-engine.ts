import { broadcast } from './events'
import { ensurePythonEnv } from './python-env'
import * as sidecar from './sidecar'

let inFlight: Promise<boolean> | null = null

/**
 * Settings → Tools → **Try again**: run the metadata engine's setup again
 * after it failed, without relaunching the app.
 *
 * The setup is `ensurePythonEnv`, the same one launch runs, so a retry builds
 * or repairs the managed venv by the same rules (the marker, the pinned
 * requirements) and searches for a base interpreter afresh, which is what
 * makes "install Python, then Try again" work. Its progress goes out on the
 * launch's own `pythonEnvProgress` event, so the status bar and Settings both
 * follow it.
 *
 * On success the sidecar is restarted once idle (`restartWhenIdle`): after a
 * failed setup it was started anyway, on whatever interpreter it could find,
 * and has to be relaunched to use the new one. A quit that has begun is not
 * undone by this: `sidecar.shutdown()` makes every later start a no-op.
 *
 * A success also says so on the event, even when the setup itself had nothing
 * to do and reported nothing (an interpreter chosen in Settings since, say).
 * Without that, the renderer would keep showing the old failure.
 *
 * Two clicks share one run, and so one restart. Answers whether the engine is
 * ready; the reason for a failure arrives on the event, as at launch.
 */
export function setUpPythonEnvAgain(): Promise<boolean> {
  inFlight ??= ensurePythonEnv((progress) => broadcast('pythonEnvProgress', progress))
    .then((result) => {
      if (!result.ok) return false
      broadcast('pythonEnvProgress', { stage: 'ready', message: 'Metadata engine ready' })
      sidecar.restartWhenIdle()
      return true
    })
    .finally(() => {
      inFlight = null
    })
  return inFlight
}
