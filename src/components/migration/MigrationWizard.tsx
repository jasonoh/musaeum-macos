import { useEffect, useRef, useState } from 'react'
import type { MigrationProgress, MigrationScan } from '@shared/metadata.types'
import { useLibraryStore } from '@/stores/library.store'
import { useUIStore } from '@/stores/ui.store'
import { CheckIcon, CloseIcon, SpinnerIcon, WarningIcon } from '@/components/shared/icons'

type Step = 'source' | 'confirm' | 'running' | 'done' | 'topup-running' | 'topup-done'

function gb(bytes: number): string {
  return `${(bytes / 1_073_741_824).toFixed(1)} GB`
}

export function MigrationWizard() {
  const openModal = useUIStore((s) => s.openModal)
  const load = useLibraryStore((s) => s.load)

  const [step, setStep] = useState<Step>('source')
  const [scanning, setScanning] = useState(false)
  const [scan, setScan] = useState<MigrationScan | null>(null)
  const [targetRoot, setTargetRoot] = useState<string | null>(null)
  const [hydrate, setHydrate] = useState(false)
  const [progress, setProgress] = useState<MigrationProgress | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The folder picker is a native dialog, and on macOS it is not modal to this
  // window: both source buttons wait for it, or a second click opens a second one
  const [picking, setPicking] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined)

  useEffect(() => () => clearInterval(pollRef.current), [])

  /** The Calibre folder, or null when the picker was canceled. Both source buttons wait on it. */
  const pickCalibrePath = async (): Promise<string | null> => {
    setPicking(true)
    try {
      return await window.Musaeum.migration.chooseCalibrePath()
    } finally {
      setPicking(false)
    }
  }

  const chooseSource = async () => {
    setError(null)
    const path = await pickCalibrePath()
    if (!path) return
    setScanning(true)
    try {
      setScan(await window.Musaeum.migration.scanCalibreLibrary(path))
      setStep('confirm')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setScanning(false)
    }
  }

  const start = async () => {
    if (!scan || !targetRoot) return
    setError(null)
    try {
      const { jobId } = await window.Musaeum.migration.startMigration({
        // No target here: main uses the folder its own dialog answered
        calibrePath: scan.calibrePath,
        hydrate
      })
      setStep('running')
      pollRef.current = setInterval(async () => {
        const p = await window.Musaeum.migration.getMigrationProgress(jobId)
        if (!p) return
        setProgress(p)
        if (p.phase === 'done' || p.phase === 'error') {
          clearInterval(pollRef.current)
          setStep(p.phase === 'done' ? 'done' : 'running')
          if (p.phase === 'error') setError(p.error ?? 'Migration failed')
        }
      }, 1_000)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const startTopUp = async () => {
    setError(null)
    setProgress(null)
    const path = await pickCalibrePath()
    if (!path) return
    try {
      const { jobId } = await window.Musaeum.migration.startPdfTopUp(path)
      setStep('topup-running')
      pollRef.current = setInterval(async () => {
        const p = await window.Musaeum.migration.getMigrationProgress(jobId)
        if (!p) return
        setProgress(p)
        if (p.phase === 'done' || p.phase === 'error') {
          clearInterval(pollRef.current)
          if (p.phase === 'done') {
            setStep('topup-done')
            void load()
          } else {
            setError(p.error ?? 'PDF import failed')
          }
        }
      }, 1_000)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * Out of a failed PDF top-up, back to the first screen. The top-up is safe to
   * run again (it says so on that screen), so a failure is something to retry,
   * not a dead end that only closing the wizard gets out of.
   */
  const backToSource = () => {
    setError(null)
    setProgress(null)
    setStep('source')
  }

  /**
   * Out of a failed migration, back to choosing where to copy — with the folder
   * cleared. A migration may have copied books before it stopped, and a second
   * run into that folder would copy them all again beside the first ones, so a
   * retry goes into a new folder: main refuses one whose `books/` is not empty,
   * and clearing the choice here means the user picks again rather than
   * pressing Start into that refusal.
   */
  const backToTarget = () => {
    setError(null)
    setProgress(null)
    setTargetRoot(null)
    setStep('confirm')
  }

  const cutover = async () => {
    setError(null)
    try {
      await window.Musaeum.migration.confirmCutover()
      await load()
      openModal(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const running =
    (step === 'running' || step === 'topup-running') && (!progress || progress.phase !== 'error')

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim/80 p-8 backdrop-blur-xs animate-fade-in">
      <div className="w-full max-w-lg rounded-xl border border-ink-700 bg-ink-900 shadow-cover-lift">
        <div className="flex items-center justify-between border-b border-ink-800 px-5 py-3">
          <h2 className="font-display text-lg text-parchment">Migrate from Calibre</h2>
          <button
            onClick={() => openModal(null)}
            disabled={running}
            className="rounded-sm p-1 text-parchment-faint hover:bg-ink-800 hover:text-parchment disabled:opacity-40"
            aria-label="Close"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5">
          {step === 'source' && (
            <div className="space-y-4">
              <p className="text-sm leading-relaxed text-parchment-dim">
                Point Musaeum at your existing Calibre library. The original library is{' '}
                <span className="text-parchment">never modified</span> — books are copied into a new
                UUID-based structure, and you confirm the switch at the end.
              </p>
              <button
                onClick={() => void chooseSource()}
                disabled={scanning || picking}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-gold-500 px-4 py-2 text-sm font-semibold text-ink-950 hover:bg-gold-400 disabled:opacity-50"
              >
                {scanning && <SpinnerIcon className="h-4 w-4" />}
                {scanning ? 'Scanning…' : 'Locate Calibre Library…'}
              </button>
              <button
                onClick={() => void startTopUp()}
                disabled={scanning || picking}
                className="w-full rounded-md border border-ink-600 px-4 py-2 text-sm text-parchment-dim hover:bg-ink-800 hover:text-parchment disabled:opacity-40"
              >
                Import PDFs from Calibre…
              </button>
              <p className="text-[11px] leading-relaxed text-parchment-faint">
                Already migrated? This re-reads your Calibre library and brings over the PDFs the
                migration skipped — attaching them to books you already have and importing PDF-only
                books as new entries. Safe to run more than once.
              </p>
            </div>
          )}

          {step === 'confirm' && scan && (
            <div className="space-y-4">
              <dl className="space-y-1.5 rounded-md bg-ink-850 p-4 text-[13px]">
                <div className="flex justify-between">
                  <dt className="text-parchment-faint">Books found</dt>
                  <dd className="font-semibold tabular-nums text-parchment">
                    {scan.bookCount.toLocaleString()}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-parchment-faint">Formats</dt>
                  <dd className="text-parchment-dim">
                    {Object.entries(scan.formatCounts)
                      .map(([f, n]) => `${n} ${f}`)
                      .join(' · ') || 'none'}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-parchment-faint">Estimated size</dt>
                  <dd className="text-parchment-dim">{gb(scan.estimatedSizeBytes)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-parchment-faint">metadata.db</dt>
                  <dd className={scan.hasMetadataDb ? 'text-gold-300' : 'text-danger-400'}>
                    {scan.hasMetadataDb ? 'Found' : 'Missing'}
                  </dd>
                </div>
              </dl>

              <div>
                <button
                  // The migration's own picker, not the library switcher: choosing
                  // where to copy must not switch the library before the cutover
                  onClick={() =>
                    void window.Musaeum.migration
                      .chooseTargetFolder()
                      .then((p) => p && setTargetRoot(p))
                  }
                  className="w-full rounded-md border border-ink-600 px-4 py-2 text-sm text-parchment-dim hover:bg-ink-800 hover:text-parchment"
                >
                  {targetRoot ? `New library: ${targetRoot}` : 'Choose New Library Folder…'}
                </button>
              </div>

              <label className="flex items-start gap-2.5 text-[13px] text-parchment-dim">
                <input
                  type="checkbox"
                  checked={hydrate}
                  onChange={(e) => setHydrate(e.target.checked)}
                  className="mt-0.5 accent-gold-500"
                />
                <span>
                  Fetch online metadata during migration
                  <span className="block text-[11px] text-parchment-faint">
                    Slower (rate-limited) — for large libraries this can run for hours. You can also
                    re-hydrate books individually later.
                  </span>
                </span>
              </label>

              <button
                onClick={() => void start()}
                disabled={!targetRoot || !scan.hasMetadataDb}
                className="w-full rounded-md bg-gold-500 px-4 py-2 text-sm font-semibold text-ink-950 hover:bg-gold-400 disabled:opacity-40"
              >
                Start Migration ({scan.bookCount.toLocaleString()} books)
              </button>
            </div>
          )}

          {(step === 'running' || step === 'topup-running') && (
            <RunningPanel
              label={
                step === 'topup-running'
                  ? progress?.phase === 'scanning'
                    ? 'Reading Calibre library'
                    : 'Copying PDFs'
                  : progress?.phase === 'hydrating'
                    ? 'Hydrating metadata'
                    : 'Copying books'
              }
              progress={progress}
              error={error}
            />
          )}

          {step === 'done' && progress && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-gold-300">
                <CheckIcon className="h-5 w-5" />
                <p className="font-display text-lg">Migration complete</p>
              </div>
              <dl className="space-y-1.5 rounded-md bg-ink-850 p-4 text-[13px]">
                <Stat label="Migrated" value={progress.migrated} />
                <Stat label="Needs review" value={progress.needsReview} highlight />
                <Stat label="No metadata found" value={progress.noMetadata} />
                <Stat label="Duplicates skipped" value={progress.duplicates} />
              </dl>
              <p className="text-[12px] leading-relaxed text-parchment-faint">
                Your Calibre library was not touched. Switching makes the new folder Musaeum's
                library root — keep the Calibre folder as an archive until you're confident.
              </p>
              <button
                onClick={() => void cutover()}
                className="w-full rounded-md bg-gold-500 px-4 py-2 text-sm font-semibold text-ink-950 hover:bg-gold-400"
              >
                Switch to New Library
              </button>
            </div>
          )}

          {step === 'topup-done' && progress && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-gold-300">
                <CheckIcon className="h-5 w-5" />
                <p className="font-display text-lg">PDF import complete</p>
              </div>
              <dl className="space-y-1.5 rounded-md bg-ink-850 p-4 text-[13px]">
                <Stat label="Attached to existing books" value={progress.attached ?? 0} />
                <Stat label="New books added" value={progress.added ?? 0} highlight />
                <Stat label="Skipped" value={progress.skipped ?? 0} />
                {(progress.errors ?? 0) > 0 && (
                  <div className="flex justify-between">
                    <dt className="text-parchment-faint">Errors</dt>
                    <dd className="tabular-nums text-danger-400">
                      {(progress.errors ?? 0).toLocaleString()}
                    </dd>
                  </div>
                )}
              </dl>
              <button
                onClick={() => openModal(null)}
                className="w-full rounded-md bg-gold-500 px-4 py-2 text-sm font-semibold text-ink-950 hover:bg-gold-400"
              >
                Done
              </button>
            </div>
          )}

          {error && (
            <p className="mt-3 flex items-start gap-1.5 text-[13px] text-danger-400">
              <WarningIcon className="mt-px h-4 w-4 shrink-0" />
              {error}
            </p>
          )}

          {/* Copying had started: name the folder, because what it holds is in no
              library and only the user can decide to delete it */}
          {step === 'running' &&
            progress?.phase === 'error' &&
            progress.total > 0 &&
            targetRoot && (
              <p className="mt-3 text-[12px] leading-relaxed text-parchment-faint">
                Books copied before it stopped are in {targetRoot}. They are not in your library;
                delete that folder when you no longer need it, and choose a new, empty folder to try
                again.
              </p>
            )}

          {(step === 'topup-running' || step === 'running') && progress?.phase === 'error' && (
            <button
              onClick={step === 'running' ? backToTarget : backToSource}
              className="mt-4 w-full rounded-md border border-ink-600 px-4 py-2 text-sm text-parchment-dim hover:bg-ink-800 hover:text-parchment"
            >
              Back
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function RunningPanel({
  label,
  progress,
  error
}: {
  label: string
  progress: MigrationProgress | null
  error: string | null
}) {
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        {!error && <SpinnerIcon className="h-5 w-5 text-gold-400" />}
        <p className="text-sm text-parchment-dim">
          {label} —{' '}
          <span className="tabular-nums">
            {progress?.completed ?? 0} of {progress?.total ?? '…'}
          </span>
        </p>
      </div>
      {progress?.currentTitle && (
        <p className="truncate font-display text-[13px] italic text-parchment-faint">
          {progress.currentTitle}
        </p>
      )}
      <div className="h-1.5 overflow-hidden rounded-full bg-ink-700">
        <div
          className="h-full rounded-full bg-gold-400 transition-[width] duration-500"
          style={{
            width: progress?.total
              ? `${Math.round((progress.completed / progress.total) * 100)}%`
              : '2%'
          }}
        />
      </div>
    </div>
  )
}

function Stat({ label, value, highlight }: { label: string; value: number; highlight?: boolean }) {
  return (
    <div className="flex justify-between">
      <dt className="text-parchment-faint">{label}</dt>
      <dd className={`tabular-nums ${highlight && value > 0 ? 'text-gold-300' : 'text-parchment'}`}>
        {value.toLocaleString()}
      </dd>
    </div>
  )
}
