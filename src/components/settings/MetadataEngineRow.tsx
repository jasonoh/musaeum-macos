import { useState } from 'react'
import { useUIStore } from '@/stores/ui.store'
import { SpinnerIcon } from '@/components/shared/icons'

/**
 * Settings → Tools: the metadata engine's setup, shown only while it is not
 * ready. Launch runs the setup once; until this row existed, a failure there
 * (no network, no Python) was retried only by relaunching the app.
 *
 * It reads the same store field the status bar does (`pythonEnv`, fed by
 * `usePythonEnv`), so the two never disagree, and **Try again** runs the
 * launch's own setup in main (`settings.setUpPythonEnv`), whose progress
 * arrives on the same event. A success leaves one line behind, here only,
 * until Settings closes: the status bar drops a ready state on purpose.
 */
export function MetadataEngineRow() {
  const pythonEnv = useUIStore((s) => s.pythonEnv)
  const [asking, setAsking] = useState(false)
  const [ready, setReady] = useState(false)

  const tryAgain = async (): Promise<void> => {
    setAsking(true)
    setReady(false)
    try {
      setReady(await window.Musaeum.settings.setUpPythonEnv())
    } catch {
      // The reason, when there is one, arrives on the progress event
    } finally {
      setAsking(false)
    }
  }

  if (ready && !pythonEnv) {
    return <p className="text-[12px] text-ok-400">The metadata engine is ready.</p>
  }
  if (!pythonEnv) return null

  const failed = pythonEnv.stage === 'failed'
  const running = asking || !failed

  return (
    <div className="space-y-1.5" role="group" aria-label="Metadata engine">
      <p
        className={`flex items-center gap-1.5 text-[12px] ${failed ? 'text-danger-400' : 'text-gold-400'}`}
      >
        {!failed && <SpinnerIcon className="h-3 w-3" />}
        {pythonEnv.message}
      </p>
      {pythonEnv.detail && (
        <p className="text-[11px] leading-relaxed text-parchment-faint wrap-anywhere">
          {pythonEnv.detail}
        </p>
      )}
      <button
        onClick={() => void tryAgain()}
        disabled={running}
        className="flex items-center gap-1.5 rounded-md border border-ink-600 px-2.5 py-1 text-[12px] text-parchment-dim hover:bg-ink-800 hover:text-parchment disabled:opacity-40"
      >
        {running && <SpinnerIcon className="h-3.5 w-3.5" />}
        {running ? 'Setting up…' : 'Try again'}
      </button>
    </div>
  )
}
