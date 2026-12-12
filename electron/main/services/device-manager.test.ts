import { mkdtempSync, renameSync, rmSync, type PathLike, type Stats, type StatsFs } from 'fs'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBook } from '../../../test/helpers/book'
import { mobiFile } from '../../../test/helpers/mobi'
import {
  closeDb,
  getBackfillExamined,
  getDb,
  getDeviceFileIdentities,
  insertBook,
  logDeviceTransfer,
  putBackfillExamined,
  putBookDeviceIdentity
} from './db'
import { setCoverEncoderForTests } from './device-covers'
import {
  deviceFileOwners,
  getConnectedDevices,
  getOnDeviceBookIds,
  noteSentFile,
  refreshDeviceContents,
  removeBookFromDevice,
  removeFilesAt,
  removeBooksFromDevice,
  removeFilesWithStem,
  scanDocuments,
  startDeviceDetection,
  stopDeviceDetection,
  titleKey
} from './device-manager'
import * as events from './events'
import * as nas from './nas-manager'

/**
 * The library's own state is not this suite's subject, but the cover pass asks
 * it exactly one question before reading a jacket — is the share up? — and
 * "offline" is one of the pass's own cases. Only that answer and the root are
 * replaced; the rest of the module, status machine included, stays real, which
 * is how `api/rest.test.ts` and `api/upload.test.ts` carry the same dependency.
 */
vi.mock('./nas-manager', async () => {
  const actual = await vi.importActual<typeof import('./nas-manager')>('./nas-manager')
  return { ...actual, isOnline: vi.fn(() => true), getLibraryRoot: vi.fn(() => null) }
})

/**
 * The codec is Chromium's and does not exist under `npm test` (see
 * `test/mocks/electron.ts`). Swapping it, rather than mocking `device-covers`,
 * leaves everything the pass decides — the names, the dedupe, the readdir, the
 * marker, the write — real. What the real codec *produces* is decided by
 * `scripts/device-cover-probe.ts` under a real Electron.
 */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

let mount: string
let documents: string

/** Write a file under documents/, creating any parent dirs. */
async function put(relPath: string, contents: string | Buffer = 'x'): Promise<string> {
  const full = join(documents, relPath)
  await fs.mkdir(join(full, '..'), { recursive: true })
  await fs.writeFile(full, contents)
  return full
}

async function exists(relPath: string): Promise<boolean> {
  return fs
    .stat(join(documents, relPath))
    .then(() => true)
    .catch(() => false)
}

beforeEach(async () => {
  mount = mkdtempSync(join(tmpdir(), 'musaeum-device-'))
  documents = join(mount, 'documents')
  await fs.mkdir(documents, { recursive: true })
})

afterEach(() => {
  rmSync(mount, { recursive: true, force: true })
})

describe('scanDocuments', () => {
  it('maps lowercased stems to every path carrying them', async () => {
    await put('Leviathan Wakes.azw3')
    await put('collection/Leviathan Wakes.mobi')
    await put('Caliban’s War.epub')

    const stems = await scanDocuments(mount)

    expect([...stems.keys()].sort()).toEqual(['caliban’s war', 'leviathan wakes'])
    expect(stems.get('leviathan wakes')).toHaveLength(2)
  })

  it('ignores .sdr sidecars, whose contents are named after the book', async () => {
    await put('Leviathan Wakes.sdr/Leviathan Wakes.apnx')

    expect(await scanDocuments(mount)).toEqual(new Map())
  })

  it('ignores dotfiles, including AppleDouble siblings', async () => {
    await put('Leviathan Wakes.azw3')
    await put('._Leviathan Wakes.azw3')

    expect(await scanDocuments(mount)).toEqual(
      new Map([['leviathan wakes', [join(documents, 'Leviathan Wakes.azw3')]]])
    )
  })

  it('stops at depth 2 and survives a missing documents/ folder', async () => {
    await put('a/b/Too Deep.epub')
    expect(await scanDocuments(mount)).toEqual(new Map())

    rmSync(documents, { recursive: true })
    expect(await scanDocuments(mount)).toEqual(new Map())
  })
})

describe('removeFilesWithStem', () => {
  it('takes the file, its AppleDouble sibling, and its .sdr folder', async () => {
    await put('Leviathan Wakes.azw3')
    await put('._Leviathan Wakes.azw3')
    await put('Leviathan Wakes.sdr/Leviathan Wakes.apnx')
    await put('Caliban’s War.epub')

    expect(await removeFilesWithStem(mount, 'leviathan wakes')).toBe(1)

    expect(await exists('Leviathan Wakes.azw3')).toBe(false)
    expect(await exists('._Leviathan Wakes.azw3')).toBe(false)
    expect(await exists('Leviathan Wakes.sdr')).toBe(false)
    // Untouched neighbor
    expect(await exists('Caliban’s War.epub')).toBe(true)
  })

  it('removes every copy of a book, including one in a subfolder', async () => {
    await put('Leviathan Wakes.azw3')
    await put('collection/Leviathan Wakes.mobi')

    expect(await removeFilesWithStem(mount, 'leviathan wakes')).toBe(2)
    expect(await scanDocuments(mount)).toEqual(new Map())
    // The folder itself is not the book's to delete
    expect(await exists('collection')).toBe(true)
  })

  it('removes nothing when no file matches', async () => {
    await put('Caliban’s War.epub')

    expect(await removeFilesWithStem(mount, 'leviathan wakes')).toBe(0)
    expect(await exists('Caliban’s War.epub')).toBe(true)
  })
})

/**
 * The presence layer sits on top of the scan, and reaching it means reaching
 * `scan()` — which is private and polls the real `/Volumes`. These tests point
 * the filesystem calls that `scan()` makes at a throwaway directory standing in
 * for `/Volumes`, so a fake Kindle can be plugged in and unplugged without
 * touching the machine's real volumes. The stand-in also decides which volumes
 * are *mounted*, because that is the whole difference between a free-space
 * reading about the device and one about the disk underneath it. Everything
 * else — the walk, the matching, the broadcasts, the database — is real code.
 */
const VOLUMES = '/Volumes'
const realFs = {
  readdir: fs.readdir,
  access: fs.access,
  stat: fs.stat,
  statfs: fs.statfs,
  open: fs.open,
  readFile: fs.readFile,
  rm: fs.rm,
  // The cover pass creates a directory and writes into it — and the suite's
  // mount path is `/Volumes/Kindle`, which on a machine with the reader plugged
  // in is the reader. The first passing run that reached this path without these
  // three rehomed would have written entries onto a real device.
  mkdir: fs.mkdir,
  writeFile: fs.writeFile,
  unlink: fs.unlink
}

let volumes: string
/**
 * Volume names the stand-in answers as mounted, and the free space each
 * reports. A name that is not in here behaves the way a bare `/Volumes`
 * directory does on the real machine: it is a directory, so `statfs` answers
 * about the filesystem that contains it.
 */
let mountedVolumes: Set<string>
let volumeFreeBytes: Map<string, number>

function mountVolume(name: string, free: number): void {
  mountedVolumes.add(name)
  volumeFreeBytes.set(name, free)
}

/** Free space a mounted volume reports from now on — a book was sent. */
function setVolumeFreeBytes(name: string, free: number): void {
  volumeFreeBytes.set(name, free)
}

/** The volume name when `target` is a volume root itself — `/Volumes/Kindle`. */
function volumeRoot(target: PathLike): string | null {
  const p = String(target)
  if (!p.startsWith(`${VOLUMES}/`)) return null
  const rest = p.slice(VOLUMES.length + 1)
  return rest.length > 0 && !rest.includes('/') ? rest : null
}

/** Filesystem calls started through the stand-in and not yet finished. */
let inFlight = 0

function rehome(target: PathLike): PathLike {
  const p = String(target)
  if (p !== VOLUMES && !p.startsWith(`${VOLUMES}/`)) return target
  return join(volumes, p.slice(VOLUMES.length))
}

async function tracked<T>(run: () => Promise<T>): Promise<T> {
  inFlight++
  try {
    return await run()
  } finally {
    inFlight--
  }
}

/** Files opened through the stand-in — the device's header reads, and only those. */
let opens = 0
/** The (unrehomed) path of each of those opens, so a test can say which volume was read. */
let openedPaths: string[] = []

/**
 * A real file handle whose `read` and `close` are tracked like the calls around
 * them. Without this, `poll()` could settle in the gap between a header's
 * `open` and its `read`, and a presence assertion would run against a device
 * that had only been walked, never read.
 */
function trackingReads<T extends Awaited<ReturnType<typeof fs.open>>>(handle: T): T {
  return new Proxy(handle, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown
      if (typeof value !== 'function') return value
      return (...args: unknown[]) =>
        tracked(() => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args))
    }
  })
}

function mountVolumesStandIn(): void {
  const readdir = realFs.readdir as unknown as (p: PathLike, o?: unknown) => Promise<unknown>
  const stat = realFs.stat as unknown as (p: PathLike, o?: unknown) => Promise<Stats>
  const statfs = realFs.statfs as unknown as (p: PathLike) => Promise<StatsFs>
  const open = realFs.open as unknown as (p: PathLike, flags?: string) => Promise<unknown>
  const readFile = realFs.readFile as unknown as (p: PathLike, o?: unknown) => Promise<unknown>
  const rm = realFs.rm as unknown as (p: PathLike, o?: unknown) => Promise<unknown>
  const mkdir = realFs.mkdir as unknown as (p: PathLike, o?: unknown) => Promise<unknown>
  const writeFile = realFs.writeFile as unknown as (
    p: PathLike,
    d?: unknown,
    o?: unknown
  ) => Promise<unknown>
  const unlink = realFs.unlink as unknown as (p: PathLike) => Promise<unknown>
  Object.assign(fs, {
    readdir: (p: PathLike, o?: unknown) => tracked(() => readdir(rehome(p), o)),
    access: (p: PathLike, mode?: number) => tracked(() => realFs.access(rehome(p), mode)),
    // A mounted volume lives on a different device from its parent directory;
    // an unmounted one is just a directory the parent filesystem still answers
    // for. Only `dev` is read off this, and only for volume roots.
    stat: (p: PathLike, o?: unknown) =>
      tracked(async () => {
        const real = await stat(rehome(p), o)
        const vol = volumeRoot(p)
        if (vol && mountedVolumes.has(vol)) return { dev: real.dev + 1 } as unknown as Stats
        return real
      }),
    statfs: (p: PathLike) =>
      tracked(async () => {
        const vol = volumeRoot(p)
        if (vol && mountedVolumes.has(vol)) {
          const bytes = volumeFreeBytes.get(vol) ?? 0
          // bsize 1 makes `bavail * bsize` exactly the number the test set
          return {
            type: 0,
            bsize: 1,
            frsize: 1,
            blocks: bytes,
            bfree: bytes,
            bavail: bytes,
            files: 0,
            ffree: 0
          } as unknown as StatsFs
        }
        return statfs(rehome(p))
      }),
    // Reading a book's own header is a filesystem call like the rest, and the
    // one that must never reach the real filesystem while the fake volume is a
    // temp directory
    open: (p: PathLike, flags?: string) =>
      tracked(async () => {
        opens++
        openedPaths.push(String(p))
        const handle = (await open(rehome(p), flags)) as Awaited<ReturnType<typeof fs.open>>
        return trackingReads(handle)
      }),
    readFile: (p: PathLike, o?: unknown) => tracked(() => readFile(rehome(p), o)),
    // Every call production code makes under /Volumes has to be rehomed, the
    // destructive ones above all: a removal this stand-in maps into the temp
    // tree is a removal that cannot reach the volume the test is standing in
    // for. (`fs.rm` was missing here, and a fixture whose name a real Kindle
    // happened to share was deleted from the real device by a passing run.)
    rm: (p: PathLike, o?: unknown) => tracked(() => rm(rehome(p), o)),
    // The cover pass's own three calls. It *creates* `system/thumbnails` and
    // writes entries into it, which is the one shape of damage this stand-in
    // exists to make impossible: without these, the suite would create that
    // directory and write into it on whatever `/Volumes/Kindle` is.
    mkdir: (p: PathLike, o?: unknown) => tracked(() => mkdir(rehome(p), o)),
    writeFile: (p: PathLike, d?: unknown, o?: unknown) => tracked(() => writeFile(rehome(p), d, o)),
    unlink: (p: PathLike) => tracked(() => unlink(rehome(p)))
  })
}

/**
 * Run exactly one poll of the stand-in `/Volumes` and wait for it to finish.
 *
 * `startDeviceDetection` fires its first scan with `void`, so there is no
 * promise to await; the scan is instead a chain of filesystem calls, and it is
 * over once none are in flight and none start again for several turns of the
 * event loop. `stopDeviceDetection` clears the 5s timer before it can fire, so
 * one call here is one scan.
 */
async function poll(): Promise<void> {
  startDeviceDetection()
  for (let quiet = 0; quiet < 5;) {
    await new Promise((r) => setImmediate(r))
    quiet = inFlight === 0 ? quiet + 1 : 0
  }
  stopDeviceDetection()
}

/**
 * Write a file into a fake volume's documents/ folder.
 */
async function putOnDevice(
  volume: string,
  relPath: string,
  contents: string | Buffer = 'x'
): Promise<void> {
  const full = join(volumes, volume, 'documents', relPath)
  await fs.mkdir(join(full, '..'), { recursive: true })
  await fs.writeFile(full, contents)
}

/** The library book these tests put on a device, as its author spells it. */
const CALIBRE_NAME = 'Banks, Iain M_/Fixture Codex, The - Iain M. Banks.azw3'

/** The path the device reports for a file in the fake volume's documents/. */
function devicePath(relPath: string): string {
  return `/Volumes/Kindle/documents/${relPath}`
}

/**
 * Whether a file is there *on the fake volume*. Distinct from `exists`, which
 * reads the throwaway directory the walk tests use — and asking the wrong one
 * of the two is how a removal test passes without touching anything.
 */
async function existsOnDevice(relPath: string): Promise<boolean> {
  // The un-shimmed `stat`: this assertion is the test's own business, and it
  // must not count as a filesystem call in flight
  return realFs
    .stat(join(volumes, 'Kindle', 'documents', relPath))
    .then(() => true)
    .catch(() => false)
}

function channels(spy: { mock: { calls: [string, unknown?][] } }): string[] {
  return spy.mock.calls.map(([channel]) => channel)
}

describe('on-device presence', () => {
  beforeEach(async () => {
    closeDb()
    const userData = app.getPath('userData')
    for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
      rmSync(join(userData, f), { force: true })
    }
    volumes = mkdtempSync(join(tmpdir(), 'musaeum-volumes-'))
    mountedVolumes = new Set()
    volumeFreeBytes = new Map()
    opens = 0
    openedPaths = []
    // `vi.restoreAllMocks` in teardown leaves a bare `vi.fn()` answering
    // `undefined`, which would silently read as "the library is away" for every
    // case after the first — so the answers this suite depends on are set per
    // case, not once.
    vi.mocked(nas.isOnline).mockReturnValue(true)
    vi.mocked(nas.getLibraryRoot).mockReturnValue(null)
    setCoverEncoderForTests(() => JPEG)
    mountVolumesStandIn()
  })

  afterEach(async () => {
    // Unplug everything before restoring the real filesystem, so the module's
    // device map does not leak into the next test
    rmSync(volumes, { recursive: true, force: true })
    volumes = mkdtempSync(join(tmpdir(), 'musaeum-volumes-'))
    await poll()
    setCoverEncoderForTests(null)
    Object.assign(fs, realFs)
    rmSync(volumes, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('announces a newly connected volume and the contents it scanned', async () => {
    await putOnDevice('Kindle', 'Leviathan Wakes.azw3')
    mountVolume('Kindle', 8_000_000_000)
    const spy = vi.spyOn(events, 'broadcast')

    await poll()

    expect(getConnectedDevices()).toEqual([
      {
        id: 'kindle:Kindle',
        kind: 'kindle',
        name: 'Kindle',
        mountPath: '/Volumes/Kindle',
        freeBytes: 8_000_000_000
      }
    ])
    // Contents are announced on connect too: the renderer has nothing to ask
    // about until it hears the device exists, and presence is a second answer
    expect(channels(spy)).toEqual(['deviceConnected', 'deviceContentsChanged'])
  })

  /**
   * A `/Volumes` entry with no filesystem on it — a mount point left behind by an
   * unclean unplug, or the volume in the moment before macOS has attached it —
   * is not a volume, and `statfs` answers about the filesystem that *contains*
   * it, which is the boot disk. Trusting that reading is how the device row came
   * to show 73.2 GB free for a Kindle with 21.3 GB: one number, read once, off
   * by an entire filesystem.
   */
  it('reports no free space for a /Volumes entry that is not a mounted volume', async () => {
    await putOnDevice('Kindle', 'Leviathan Wakes.azw3')

    await poll()

    expect(getConnectedDevices()).toEqual([
      {
        id: 'kindle:Kindle',
        kind: 'kindle',
        name: 'Kindle',
        mountPath: '/Volumes/Kindle',
        freeBytes: null
      }
    ])
  })

  it('re-reads free space every poll and announces the change', async () => {
    mountVolume('Kindle', 8_000_000_000)
    await putOnDevice('Kindle', 'Leviathan Wakes.azw3')
    await poll()
    expect(getConnectedDevices()[0]!.freeBytes).toBe(8_000_000_000)

    // A book was sent: the same device, with less room on it
    setVolumeFreeBytes('Kindle', 7_500_000_000)
    const spy = vi.spyOn(events, 'broadcast')

    await poll()

    expect(getConnectedDevices()[0]!.freeBytes).toBe(7_500_000_000)
    expect(channels(spy)).toEqual(['deviceChanged'])
    expect(spy.mock.calls[0]![1]).toMatchObject({ id: 'kindle:Kindle', freeBytes: 7_500_000_000 })

    // An unchanged reading is not news
    spy.mockClear()
    await poll()
    expect(channels(spy)).toEqual([])
  })

  it('matches a book by its sanitized title, case-folded and extension-agnostic', async () => {
    // Sent as azw3, sitting on the device as mobi, shouting its name
    await putOnDevice('Kindle', 'LEVIATHAN WAKES.mobi')
    // The colon never survived `sanitizeTitle` on the way to the device
    await putOnDevice('Kindle', 'Hard-Boiled Wonderland The End.azw3')
    insertBook(makeBook('a', 'Leviathan Wakes'))
    insertBook(makeBook('b', 'Hard-Boiled Wonderland: The End'))
    insertBook(makeBook('c', 'Caliban’s War'))

    await poll()

    expect(getOnDeviceBookIds('kindle:Kindle').sort()).toEqual(['a', 'b'])
  })

  it('matches a title whose accents the device stored decomposed', async () => {
    // The Kindle's filesystem hands names back as NFD (`e` + U+0301) while the
    // library holds the title as NFC (`é`) — the same name, different bytes
    await putOnDevice('Kindle', 'Me\u0301ridien Fixture.azw3')
    mountVolume('Kindle', 8_000_000_000)
    insertBook(makeBook('a', 'M\u00e9ridien Fixture'))

    await poll()

    expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
  })

  it('answers per device, and says nothing about one that is not connected', async () => {
    await putOnDevice('Kindle A', 'Leviathan Wakes.azw3')
    await putOnDevice('Kindle B', 'Caliban’s War.epub')
    insertBook(makeBook('a', 'Leviathan Wakes'))
    insertBook(makeBook('b', 'Caliban’s War'))

    await poll()

    expect(getOnDeviceBookIds('kindle:Kindle A')).toEqual(['a'])
    expect(getOnDeviceBookIds('kindle:Kindle B')).toEqual(['b'])
    expect(getOnDeviceBookIds('kindle:Nothing Here')).toEqual([])
  })

  /**
   * The cold-start half of presence, from the main process's side: the scan
   * fixes the device files, but the book set is read at *call* time. The
   * on-connect catalog sync can finish after the device scan, and when it does
   * the same device contents have to produce a different answer — which is why
   * the renderer recomputes on `libraryChanged` as well as on
   * `deviceContentsChanged`. A presence list computed once, at scan time, is
   * the bug this pins shut.
   */
  it('recomputes against the current book set, not the one present at scan time', async () => {
    await putOnDevice('Kindle', 'Leviathan Wakes.azw3')

    await poll()

    expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
    insertBook(makeBook('a', 'Leviathan Wakes'))
    expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
  })

  /**
   * The file keeps the name it was sent under, and the title keeps moving after
   * that. A book retitled since its send used to read as absent — inviting a
   * second send, which is how a byte-identical duplicate (same EXTH 113, same
   * md5) ended up on a real Kindle. The name we wrote is the one fact the device
   * cannot give back, so the send records it.
   */
  it('keeps a book present when the file still carries the name it was sent under', async () => {
    const sentAs = 'The Nerd Reich Silicon Valley Fascism and the War on Democracy.azw3'
    await putOnDevice('Kindle', sentAs)
    insertBook(makeBook('a', 'The Nerd Reich'))

    await poll()
    expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])

    noteSentFile('kindle:Kindle', 'a', sentAs)

    expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
  })

  it('drops that claim again when the file it names is gone from the device', async () => {
    await putOnDevice('Kindle', 'Old Title.azw3')
    insertBook(makeBook('a', 'New Title'))
    noteSentFile('kindle:Kindle', 'a', 'Old Title.azw3')
    await poll()
    expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])

    rmSync(join(volumes, 'Kindle/documents/Old Title.azw3'))
    await poll()

    expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
  })

  it('removes a book whose file is still under the title it was sent with', async () => {
    await putOnDevice('Kindle', 'Old Title.azw3')
    insertBook(makeBook('a', 'New Title'))
    noteSentFile('kindle:Kindle', 'a', 'Old Title.azw3')
    await poll()

    expect(await removeBookFromDevice('a', 'kindle:Kindle')).toEqual({ removed: 1 })
    expect(await exists('Old Title.azw3')).toBe(false)
  })

  it('stays quiet when a re-scan finds the same stems', async () => {
    await putOnDevice('Kindle', 'Leviathan Wakes.azw3')
    await poll()
    const spy = vi.spyOn(events, 'broadcast')

    await poll()

    expect(channels(spy)).toEqual([])
  })

  it('self-heals when files change on the device, even at an unchanged file count', async () => {
    await putOnDevice('Kindle', 'Leviathan Wakes.azw3')
    insertBook(makeBook('a', 'Leviathan Wakes'))
    insertBook(makeBook('b', 'Caliban’s War'))
    await poll()
    expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])

    // Swapped on the Kindle itself, outside Musaeum: one file before, one
    // after, so only comparing the stems can tell that anything happened
    rmSync(join(volumes, 'Kindle/documents/Leviathan Wakes.azw3'))
    await putOnDevice('Kindle', 'Caliban’s War.epub')
    const spy = vi.spyOn(events, 'broadcast')

    await poll()

    expect(channels(spy)).toEqual(['deviceContentsChanged'])
    expect(spy.mock.calls[0]![1]).toBe('kindle:Kindle')
    expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['b'])
  })

  /**
   * Presence by what the file says about *itself*.
   *
   * The filename rule only sees books Musaeum wrote itself: every other tool
   * names its files its own way, and Calibre writes
   * `{author_sort}/{title} - {authors}.ext`. Measured on the real device, that
   * rule recognized 86 of 1,555 book files where the title inside each file
   * reaches 1,343 — so the badge was silent for most of the library, and "Send
   * to {device}" was offered for books already on the device.
   */
  describe('by the title inside the file', () => {
    it('finds a book by it, in a file another tool named (AC1)', async () => {
      await putOnDevice(
        'Kindle',
        CALIBRE_NAME,
        mobiFile({
          title: 'The Fixture Codex',
          author: 'Banks, Iain M.',
          uuid: '26ff164d-f8d1-4588-b0e7-45fffa91c871',
          cdetype: 'EBOK'
        })
      )
      insertBook({ ...makeBook('a', 'The Fixture Codex'), author: 'Iain M. Banks' })

      await poll()

      // The name alone would have missed it: Calibre's stem carries a
      // " - {author}" tail no library title has
      const stems = await scanDocuments('/Volumes/Kindle')
      expect(stems.has(titleKey('The Fixture Codex'))).toBe(false)
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
    })

    /**
     * The copy on a device keeps the name it was written under, so a retitle in
     * the library leaves the file answering to the old spelling while the file's
     * own title is the one the library uses now. Presence follows the file, so
     * the book stays "On {device}" instead of being offered for a second send.
     *
     * What this does *not* claim: a retitle does not rewrite the bytes of a copy
     * already on the device, so a file whose own title is the old one still
     * reads as absent. The send receipt (`noteSentFile`) covers that for books
     * we sent; for books another tool put there it stays open, which is why the
     * invariant doc still records it as a gap.
     */
    it('keeps a book present when its file was named for a title the library moved on from (AC2)', async () => {
      await putOnDevice(
        'Kindle',
        'Banks, Iain M_/Fixture Codex, The - Iain M. Banks.azw3',
        mobiFile({ title: 'The Fixture Codex', author: 'Iain M. Banks', cdetype: 'EBOK' })
      )
      insertBook({ ...makeBook('a', 'The Fixture Codex'), author: 'Iain M. Banks' })

      await poll()

      const stems = await scanDocuments('/Volumes/Kindle')
      expect(stems.has(titleKey('The Fixture Codex'))).toBe(false)
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
    })

    it('leaves a book absent when the file carries a different title (AC3)', async () => {
      // A real residual: the title is truncated inside the file, so it is a
      // different string from the library's and the match is refused
      await putOnDevice(
        'Kindle',
        'Pink, Daniel H_/Fixture Drive - Daniel H. Pink.azw3',
        mobiFile({
          title: 'Fixture Drive: The Surprising Truth About What Motiv',
          author: 'Daniel H. Pink'
        })
      )
      insertBook({
        ...makeBook('a', 'Fixture Drive: The Surprising Truth About What Motivates Us')
      })

      await poll()

      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
    })

    it('still matches a book by its filename when the header says nothing (AC4)', async () => {
      // What Musaeum writes itself, and what it must keep seeing: the file is
      // not a MOBI at all, so the name is all there is
      await putOnDevice('Kindle', 'Leviathan Wakes.azw3', 'not a mobi at all')
      insertBook(makeBook('a', 'Leviathan Wakes'))

      await poll()

      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
    })

    it('falls back to the filename rule for a file it cannot read (AC4)', async () => {
      // Same unreadable file, a name no library title matches: the fallback
      // must not invent a title for it either
      await putOnDevice('Kindle', 'Banks, Iain M_/Fixture Codex, The - Iain M. Banks.azw3', '')
      insertBook({ ...makeBook('a', 'The Fixture Codex'), author: 'Iain M. Banks' })

      await poll()

      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
    })

    /**
     * The one direction this rule can lie in is a false positive — the badge
     * claiming a book that is on the device when a different book is. Two
     * library books sharing a normalized title, and a file that names neither,
     * is that case: it must read as absent rather than be credited to one of
     * them. Re-sending a book costs a copy; being told it is on the device when
     * it is not costs trust in the count.
     */
    it('refuses to guess when two books share a title and the file names no author (AC5)', async () => {
      await putOnDevice(
        'Kindle',
        'Banks, Iain M_/Fixture Codex, The - Iain M. Banks.azw3',
        mobiFile({ title: 'The Fixture Codex', cdetype: 'EBOK' })
      )
      insertBook({ ...makeBook('a', 'The Fixture Codex'), author: 'Iain M. Banks' })
      insertBook({ ...makeBook('b', 'The Fixture Codex'), author: 'Someone Else' })

      await poll()

      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
    })

    it('credits the book whose author the file agrees with (AC5)', async () => {
      await putOnDevice(
        'Kindle',
        'Banks, Iain M_/Fixture Codex, The - Iain M. Banks.azw3',
        // The order the other tool writes the name in is not a difference
        mobiFile({ title: 'The Fixture Codex', author: 'Banks, Iain M.', cdetype: 'EBOK' })
      )
      insertBook({ ...makeBook('a', 'The Fixture Codex'), author: 'Iain M. Banks' })
      insertBook({ ...makeBook('b', 'The Fixture Codex'), author: 'Someone Else' })

      await poll()

      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
    })

    /**
     * Two library books can share a title and differ in format — a PDF and an
     * EPUB/MOBI of the same volume. The filename rule is extension-agnostic and
     * author-blind, so before it was guarded one file named for the title made
     * BOTH read "On {device}" (the PDF's badge lit for a copy never sent), and
     * removing either deleted the other's file. The title-and-author inside the
     * file is what tells them apart.
     */
    describe('two books that share a title', () => {
      const SENT = 'The Fixture Codex.azw3'

      it('credits only the book the file’s own author agrees with', async () => {
        await putOnDevice(
          'Kindle',
          SENT,
          mobiFile({ title: 'The Fixture Codex', author: 'Iain M. Banks & Another Hand' })
        )
        insertBook({
          ...makeBook('epub', 'The Fixture Codex'),
          author: 'Iain M. Banks & Another Hand'
        })
        insertBook({ ...makeBook('pdf', 'The Fixture Codex'), author: 'Iain M. Banks' })

        await poll()

        expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['epub'])
      })

      it('does not let the filename alone credit either of them', async () => {
        // A deliberate cost: a file whose header cannot be read, and that no send
        // receipt names, is unattributable — a false positive costs more than a re-send
        await putOnDevice('Kindle', SENT, 'not a mobi at all')
        insertBook({
          ...makeBook('epub', 'The Fixture Codex'),
          author: 'Iain M. Banks & Another Hand'
        })
        insertBook({ ...makeBook('pdf', 'The Fixture Codex'), author: 'Iain M. Banks' })

        await poll()

        expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
      })

      it('still credits the book a send receipt names, and only that one', async () => {
        await putOnDevice('Kindle', SENT, 'not a mobi at all')
        insertBook({
          ...makeBook('epub', 'The Fixture Codex'),
          author: 'Iain M. Banks & Another Hand'
        })
        insertBook({ ...makeBook('pdf', 'The Fixture Codex'), author: 'Iain M. Banks' })
        noteSentFile('kindle:Kindle', 'epub', SENT)

        await poll()

        expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['epub'])
      })

      it('removing the book that was not sent touches nothing, and removing the sent one does', async () => {
        await putOnDevice(
          'Kindle',
          SENT,
          mobiFile({ title: 'The Fixture Codex', author: 'Iain M. Banks & Another Hand' })
        )
        insertBook({
          ...makeBook('epub', 'The Fixture Codex'),
          author: 'Iain M. Banks & Another Hand'
        })
        insertBook({ ...makeBook('pdf', 'The Fixture Codex'), author: 'Iain M. Banks' })
        await poll()

        await expect(removeBookFromDevice('pdf', 'kindle:Kindle')).rejects.toThrow(/is not on/)
        expect(await existsOnDevice(SENT)).toBe(true)

        expect(await removeBookFromDevice('epub', 'kindle:Kindle')).toEqual({ removed: 1 })
        expect(await existsOnDevice(SENT)).toBe(false)
      })
    })

    /**
     * Removal is the inverse of presence, and has to be: a book the app shows
     * as "On {device}" that refuses to come off is the same inconsistency the
     * send receipt had to fix, in the other direction.
     */
    it('removes the file that made a book present, whoever named it (AC6)', async () => {
      await putOnDevice(
        'Kindle',
        CALIBRE_NAME,
        mobiFile({ title: 'The Fixture Codex', author: 'Banks, Iain M.' })
      )
      await putOnDevice(
        'Kindle',
        'Banks, Iain M_/Fixture Codex, The - Iain M. Banks.sdr/Fixture Codex, The.apnx'
      )
      insertBook({ ...makeBook('a', 'The Fixture Codex'), author: 'Iain M. Banks' })
      await poll()
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])

      expect(await removeBookFromDevice('a', 'kindle:Kindle')).toEqual({ removed: 1 })

      expect(await existsOnDevice(CALIBRE_NAME)).toBe(false)
      // Reading position and annotations go with it, as they do on the device
      expect(await existsOnDevice('Banks, Iain M_/Fixture Codex, The - Iain M. Banks.sdr')).toBe(
        false
      )
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
    })

    it('removes several books in one call and updates presence once (bulk)', async () => {
      await putOnDevice('Kindle', 'Fixture Alpha.azw3')
      await putOnDevice('Kindle', 'Fixture Beta.epub')
      insertBook(makeBook('a', 'Fixture Alpha'))
      insertBook(makeBook('b', 'Fixture Beta'))
      insertBook(makeBook('c', 'Fixture Gamma'))
      await poll()
      expect(getOnDeviceBookIds('kindle:Kindle').sort()).toEqual(['a', 'b'])

      const result = await removeBooksFromDevice(['a', 'b'], 'kindle:Kindle')

      expect(result).toEqual({ removed: ['a', 'b'], failed: [] })
      expect(await existsOnDevice('Fixture Alpha.azw3')).toBe(false)
      expect(await existsOnDevice('Fixture Beta.epub')).toBe(false)
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
    })

    it('reports a book that is not on the device or unknown, and still removes the rest (bulk)', async () => {
      await putOnDevice('Kindle', 'Fixture Alpha.azw3')
      await putOnDevice('Kindle', 'Fixture Beta.azw3')
      insertBook(makeBook('a', 'Fixture Alpha'))
      insertBook(makeBook('b', 'Fixture Beta'))
      insertBook(makeBook('c', 'Fixture Gamma'))
      await poll()

      const result = await removeBooksFromDevice(['a', 'c', 'nope', 'b'], 'kindle:Kindle')

      expect(result.removed).toEqual(['a', 'b'])
      expect(result.failed).toEqual([
        { bookId: 'c', error: '“Fixture Gamma” is not on Kindle' },
        { bookId: 'nope', error: 'Book not found' }
      ])
      expect(await existsOnDevice('Fixture Alpha.azw3')).toBe(false)
      expect(await existsOnDevice('Fixture Beta.azw3')).toBe(false)
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
    })

    it('throws only when the device is not connected (bulk)', async () => {
      await expect(removeBooksFromDevice(['a'], 'kindle:Nowhere')).rejects.toThrow(
        'Device is not connected'
      )
    })
  })

  /**
   * The poll is the one path that runs on a timer, against a mount whose
   * per-file latency — not its bytes — is the cost: a cold pass over a real
   * Kindle's 1,555 files measures ~72s. So the poll walks documents/ and
   * compares stems, and never opens a book; the headers are read behind it, and
   * the facts are cached keyed by path + size + mtime so a later pass — a
   * reconnect, a send, a scan that noticed a file appear — reads only what
   * moved.
   */
  describe('the cost of knowing', () => {
    it('reads no header on the 5s poll (AC8)', async () => {
      await putOnDevice(
        'Kindle',
        CALIBRE_NAME,
        mobiFile({ title: 'The Fixture Codex', author: 'Banks, Iain M.' })
      )

      await poll()
      const afterFirstPass = opens
      expect(afterFirstPass).toBeGreaterThan(0)

      const spy = vi.spyOn(events, 'broadcast')
      await poll()

      expect(opens).toBe(afterFirstPass)
      expect(channels(spy)).toEqual([])
    })

    it('re-reads nothing when a pass finds the same files (AC8)', async () => {
      await putOnDevice(
        'Kindle',
        CALIBRE_NAME,
        mobiFile({ title: 'The Fixture Codex', author: 'Banks, Iain M.' })
      )
      insertBook({ ...makeBook('a', 'The Fixture Codex'), author: 'Iain M. Banks' })
      await poll()
      const readOnConnect = opens
      expect(readOnConnect).toBeGreaterThan(0)

      // The facts a reconnect needs are in the database, keyed by the file's
      // path and version — which is what the second pass reads them from
      const cached = getDeviceFileIdentities([devicePath(CALIBRE_NAME)])
      // Stored as the writer padded it (`nulPadded` is the fixture's default,
      // as it is 3,788 real EXTH records'): stripping that is `sanitizeTitle`'s
      // job, at comparison time, not the reader's
      expect(cached.get(devicePath(CALIBRE_NAME))).toMatchObject({
        title: 'The Fixture Codex'
      })

      await refreshDeviceContents('kindle:Kindle')
      await poll()

      expect(opens).toBe(readOnConnect)
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
    })

    /**
     * The file set is compared by stem, so a book the device replaced under the
     * same name is invisible to the poll — the pass that a send or a reconnect
     * runs is what picks its new header up. Size and mtime are what make that a
     * re-read rather than a belief: the old facts are keyed to the old file.
     */
    it('re-reads a file the device replaced under the same name', async () => {
      const name = 'Banks, Iain M_/Fixture Codex, The - Iain M. Banks.azw3'
      await putOnDevice(
        'Kindle',
        name,
        mobiFile({ title: 'The Fixture Codex', author: 'Iain M. Banks' })
      )
      insertBook({ ...makeBook('a', 'The Fixture Codex'), author: 'Iain M. Banks' })
      await poll()
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])

      await putOnDevice('Kindle', name, mobiFile({ title: 'Something Else Entirely' }))
      await refreshDeviceContents('kindle:Kindle')
      await poll()

      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual([])
    })

    it('drops what it knew about a file that left the device', async () => {
      await putOnDevice(
        'Kindle',
        CALIBRE_NAME,
        mobiFile({ title: 'The Fixture Codex', author: 'Banks, Iain M.' })
      )
      await putOnDevice(
        'Kindle',
        'Pink, Daniel H_/Fixture Drive - Daniel H. Pink.azw3',
        mobiFile({ title: 'Drive' })
      )
      insertBook({ ...makeBook('a', 'The Fixture Codex'), author: 'Iain M. Banks' })
      await poll()
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])

      rmSync(join(volumes, 'Kindle/documents/Pink, Daniel H_'), { recursive: true })
      await poll()

      // The row goes with the file, and the entry in the reading goes with it:
      // a stale one would keep claiming a book that is no longer there
      expect(
        getDeviceFileIdentities([devicePath('Pink, Daniel H_/Fixture Drive - Daniel H. Pink.azw3')])
          .size
      ).toBe(0)
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
    })
  })

  /**
   * The cover pass: the entries for the library already on the device.
   *
   * Slice 1 writes one entry per send. That leaves every file the device
   * acquired before it — the 1,567 measured on 2026-09-17, of which 77 were ever
   * given an entry by hand — with no cover at all, which is the whole of the
   * owner's complaint. So the pass runs behind the header pass, which is where
   * its input (each file's own EXTH 113/501) comes from, and reads nothing off
   * the device itself.
   */
  describe('the cover pass', () => {
    // The entry names are spelled out, never derived from `deviceCoverName`: the
    // device's spelling is an external fact and the expectation has to be one too
    const U1 = '5f8e82e4-671f-46b8-9d7c-808c2755dc8b'
    const U2 = '1b3e27dc-8ba1-4c74-9920-838a02c3c444'
    const U3 = '26ff164d-f8d1-4588-b0e7-45fffa91c871'
    const ENTRY_1 = 'thumbnail_5f8e82e4-671f-46b8-9d7c-808c2755dc8b_EBOK_portrait.jpg'
    const ENTRY_2 = 'thumbnail_1b3e27dc-8ba1-4c74-9920-838a02c3c444_EBOK_portrait.jpg'
    const ENTRY_3 = 'thumbnail_26ff164d-f8d1-4588-b0e7-45fffa91c871_EBOK_portrait.jpg'

    /** The share the library lives on, per case. */
    let share: string

    beforeEach(async () => {
      share = mkdtempSync(join(tmpdir(), 'musaeum-share-'))
      vi.mocked(nas.getLibraryRoot).mockReturnValue(share)
    })

    afterEach(() => {
      rmSync(share, { recursive: true, force: true })
    })

    /** A book's jacket on the share. The bytes do not matter: the codec is swapped. */
    async function putJacket(bookId: string): Promise<void> {
      const dir = join(share, 'books', bookId)
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(join(dir, 'cover_full.jpg'), 'not an image — the codec is swapped')
    }

    /** A book that has a jacket to write on the device. */
    function bookWithCover(id: string, title: string, author?: string): void {
      insertBook({
        ...makeBook(id, title),
        ...(author ? { author } : {}),
        coverFullPath: 'cover_full.jpg'
      })
    }

    /**
     * The entries in a fake volume's cover cache, sorted — `[]` when the cache
     * does not exist. The un-shimmed `readdir`: this is the test's own business
     * and must not count as a filesystem call in flight.
     */
    async function entriesOn(volume: string): Promise<string[]> {
      return realFs
        .readdir(join(volumes, volume, 'system', 'thumbnails'))
        .then((names) => names.sort())
        .catch((): string[] => [])
    }

    /** The pass's own log lines, and only those. */
    function coversLines(spy: { mock: { calls: unknown[][] } }): string[] {
      return spy.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes('covers on'))
    }

    it('writes the entries a device’s own library is missing, and opens no file to do it (AC11)', async () => {
      // A file Musaeum named, a file Calibre named, and one the library does not
      // have at all — the three cases the pass has to tell apart
      await putOnDevice(
        'Kindle',
        'Leviathan Wakes.azw3',
        mobiFile({ title: 'Leviathan Wakes', uuid: U1, cdetype: 'EBOK' })
      )
      await putOnDevice(
        'Kindle',
        CALIBRE_NAME,
        mobiFile({
          title: 'The Fixture Codex',
          author: 'Banks, Iain M.',
          uuid: U2,
          cdetype: 'EBOK'
        })
      )
      await putOnDevice(
        'Kindle',
        'Unknown Thing.azw3',
        mobiFile({ title: 'Nobody’s Book', uuid: U3, cdetype: 'EBOK' })
      )
      bookWithCover('a', 'Leviathan Wakes')
      bookWithCover('b', 'The Fixture Codex', 'Iain M. Banks')
      await putJacket('a')
      await putJacket('b')
      mountVolume('Kindle', 8_000_000_000)

      await poll()

      expect(await entriesOn('Kindle')).toEqual([ENTRY_1, ENTRY_2].sort())
      // Nobody's book is on the device and carries an identity, but no library
      // book is it, so nothing names an entry for it
      expect(await entriesOn('Kindle')).not.toContain(ENTRY_3)
      // The pass reads nothing off the device: three header reads for three
      // files, and not one more. Reading each file's identity here instead of
      // taking it from the cache would be ~72s of opens on a cold device.
      expect(opens).toBe(3)
      // The entries are on the device by the time the connect settles, and what
      // presence answers is unchanged by any of it
      expect(getOnDeviceBookIds('kindle:Kindle').sort()).toEqual(['a', 'b'])
    })

    it('answers the file→book direction consistently with presence (AC13)', async () => {
      await putOnDevice(
        'Kindle',
        'Leviathan Wakes.azw3',
        mobiFile({ title: 'Leviathan Wakes', uuid: U1, cdetype: 'EBOK' })
      )
      await putOnDevice(
        'Kindle',
        CALIBRE_NAME,
        mobiFile({
          title: 'The Fixture Codex',
          author: 'Banks, Iain M.',
          uuid: U2,
          cdetype: 'EBOK'
        })
      )
      bookWithCover('a', 'Leviathan Wakes')
      bookWithCover('b', 'The Fixture Codex', 'Iain M. Banks')
      await putJacket('a')
      await putJacket('b')

      await poll()

      const owners = deviceFileOwners('kindle:Kindle')
      const present = getOnDeviceBookIds('kindle:Kindle')

      // By hand, first: the pairs this fixture is built to produce
      expect(owners.map((o) => [o.path, o.bookId]).sort()).toEqual(
        [
          [devicePath('Leviathan Wakes.azw3'), 'a'],
          [devicePath(CALIBRE_NAME), 'b']
        ].sort()
      )

      // Then as a property: every pair this view produces is one presence agrees
      // with, over a file the current scan holds, carrying the identity that
      // names the entry. This is the case that catches the reverse rule drifting
      // away from the forward one — the two share `pathsCarryingBook`, and if a
      // later edit gives either its own copy, this loop is what reddens.
      const scanned = new Set([...(await scanDocuments('/Volumes/Kindle')).values()].flat())
      for (const pair of owners) {
        expect(present).toContain(pair.bookId)
        expect(scanned.has(pair.path)).toBe(true)
        expect(pair.uuid).toBeTruthy()
        expect(pair.cdetype).toBeTruthy()
      }
    })

    it('gives no entry to a file that names neither of two books sharing its title (AC12)', async () => {
      // The ambiguity guard, seen from the cover side: neither book can claim
      // this file, so no jacket may be put on it. Its neighbor, which carries
      // the author, is claimed and gets one.
      await putOnDevice(
        'Kindle',
        CALIBRE_NAME,
        mobiFile({ title: 'The Fixture Codex', uuid: U2, cdetype: 'EBOK' })
      )
      await putOnDevice(
        'Kindle',
        'Banks, Iain M_/Fixture Codex, The - Iain M. Banks.mobi',
        mobiFile({
          title: 'The Fixture Codex',
          author: 'Banks, Iain M.',
          uuid: U3,
          cdetype: 'EBOK'
        })
      )
      bookWithCover('a', 'The Fixture Codex', 'Iain M. Banks')
      bookWithCover('b', 'The Fixture Codex', 'Someone Else')
      await putJacket('a')
      await putJacket('b')

      await poll()

      expect(deviceFileOwners('kindle:Kindle').map((o) => o.path)).toEqual([
        devicePath('Banks, Iain M_/Fixture Codex, The - Iain M. Banks.mobi')
      ])
      expect(await entriesOn('Kindle')).toEqual([ENTRY_3])
    })

    it('gives no entry to a file two books both claim (AC17a)', async () => {
      // The name says one book, the title inside it another, and both are true:
      // presence answers with both, and a jacket chosen between them is a jacket
      // on the wrong book
      await putOnDevice(
        'Kindle',
        'Loose Ends.azw3',
        mobiFile({ title: 'Caliban’s War', uuid: U1, cdetype: 'EBOK' })
      )
      bookWithCover('a', 'Loose Ends')
      bookWithCover('b', 'Caliban’s War')
      await putJacket('a')
      await putJacket('b')

      await poll()

      expect(getOnDeviceBookIds('kindle:Kindle').sort()).toEqual(['a', 'b'])
      expect(
        deviceFileOwners('kindle:Kindle')
          .map((o) => o.bookId)
          .sort()
      ).toEqual(['a', 'b'])
      expect(await entriesOn('Kindle')).toEqual([])
    })

    it('writes nothing while the library is away, and changes no presence (AC16a)', async () => {
      // A pass that runs unasked over a whole device is a different exposure
      // from one send: the encoder is synchronous on this process, so a jacket
      // under a share that has gone is a stall rather than a caught error.
      // Offline costs the entries, and nothing else.
      await putOnDevice(
        'Kindle',
        'Leviathan Wakes.azw3',
        mobiFile({ title: 'Leviathan Wakes', uuid: U1, cdetype: 'EBOK' })
      )
      bookWithCover('a', 'Leviathan Wakes')
      await putJacket('a')
      vi.mocked(nas.isOnline).mockReturnValue(false)

      await poll()

      expect(await entriesOn('Kindle')).toEqual([])
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
    })

    it('fails every write without failing the connect, and leaves presence standing (AC16)', async () => {
      await putOnDevice(
        'Kindle',
        'Leviathan Wakes.azw3',
        mobiFile({ title: 'Leviathan Wakes', uuid: U1, cdetype: 'EBOK' })
      )
      bookWithCover('a', 'Leviathan Wakes')
      await putJacket('a')
      // `system` is a file, so the cache directory cannot be created: the same
      // refusal slice 1's own case uses, now arriving on the connect path
      await fs.writeFile(join(volumes, 'Kindle', 'system'), 'not a directory')
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

      await poll()

      expect(await entriesOn('Kindle')).toEqual([])
      // The header pass's own results are untouched — that is what "non-fatal"
      // buys, and the book's bytes are on the device either way
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
      expect(coversLines(log)).toEqual([expect.stringContaining('1 failed')])
    })

    it('writes no entry for a file that left the device, and keeps the one it has (AC16)', async () => {
      await putOnDevice(
        'Kindle',
        'Leviathan Wakes.azw3',
        mobiFile({ title: 'Leviathan Wakes', uuid: U1, cdetype: 'EBOK' })
      )
      await putOnDevice(
        'Kindle',
        CALIBRE_NAME,
        mobiFile({
          title: 'The Fixture Codex',
          author: 'Banks, Iain M.',
          uuid: U2,
          cdetype: 'EBOK'
        })
      )
      bookWithCover('a', 'Leviathan Wakes')
      bookWithCover('b', 'The Fixture Codex', 'Iain M. Banks')
      await putJacket('a')
      await putJacket('b')
      await poll()
      expect(await entriesOn('Kindle')).toEqual([ENTRY_1, ENTRY_2].sort())

      // Removed on the device itself, outside Musaeum: the poll compares stems
      // and the header pass behind it re-reads what moved
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      rmSync(join(volumes, 'Kindle', 'documents', CALIBRE_NAME))
      await poll()

      // The scan is what decides a file exists, so a file that is gone is not
      // one the pass can name an entry for — and its book drops out of presence
      // with it. The *entry* stays: nothing in this feature deletes one, and the
      // only file it ever deletes is the marker of the entry it is writing.
      expect(deviceFileOwners('kindle:Kindle').map((o) => o.path)).toEqual([
        devicePath('Leviathan Wakes.azw3')
      ])
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
      expect(await entriesOn('Kindle')).toEqual([ENTRY_1, ENTRY_2].sort())
      // The pass ran again and wrote nothing: the entry that is already on the
      // device is decided by the cache listing, before any jacket is read
      expect(coversLines(log)).toEqual([expect.stringContaining('0 written')])
    })

    it('runs no pass for a device whose files the library cannot attribute (AC17)', async () => {
      // The same guard, arrived at from the other side — and the side that
      // actually needs it. The case above is decided one level up, by
      // `runKeyPass`'s own empty-candidates return; this one has files, the
      // header pass reads them, and the cover pass's own `owners.length` guard is
      // what stops it. Without that guard the pass still runs, reads the device's
      // cache directory and reports a line of zeros for a device there is nothing
      // to say about. (Found by the mutation campaign: removing the guard left
      // the suite green, which is what a decider resting on its neighbor looks
      // like.)
      await putOnDevice(
        'Kindle',
        'Unknown Thing.azw3',
        mobiFile({ title: 'Nobody’s Book', uuid: U3, cdetype: 'EBOK' })
      )
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

      await poll()

      expect(opens).toBe(1)
      expect(coversLines(log)).toEqual([])
      expect(await entriesOn('Kindle')).toEqual([])
    })

    it('runs no pass at all for a device whose scan enumerated nothing (AC17)', async () => {
      // An empty file list is also what a volume mid-unmount looks like, and the
      // guard is `runKeyPass`'s own empty-candidates return — the same call
      // `pruneKeyCache` makes. Two devices, only one of them with anything to
      // read, so the instrument is shown firing where it should and not where it
      // should not.
      await fs.mkdir(join(volumes, 'Kindle', 'system', 'thumbnails'), { recursive: true })
      mountVolume('Kindle', 4_000_000_000)

      await putOnDevice(
        'Kindle Two',
        'Leviathan Wakes.azw3',
        mobiFile({ title: 'Leviathan Wakes', uuid: U1, cdetype: 'EBOK' })
      )
      bookWithCover('a', 'Leviathan Wakes')
      await putJacket('a')
      mountVolume('Kindle Two', 4_000_000_000)

      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      await poll()

      // The decider is the pass having *run*, named by its own log line — a
      // device with nothing to name an entry for would write nothing either way,
      // so the absence of writes decides nothing on its own.
      expect(coversLines(log)).toEqual([expect.stringContaining('covers on Kindle Two')])
      expect(await entriesOn('Kindle')).toEqual([])
      expect(await entriesOn('Kindle Two')).toEqual([ENTRY_1])
    })
  })

  /**
   * The send receipt that survives an unplug: the EXTH 113 of the file a send
   * put on the device, recorded against the book (`book_device_identity`).
   *
   * A device copy keeps the name and the embedded title it was sent with, so a
   * retitle afterwards leaves it matching nothing — and `noteSentFile`, which
   * bridges that, is in memory and dies with the connection. The fixtures are
   * titles that cannot exist on a real device, real MOBI bytes, and a "restart"
   * that really is the disconnect path: the volume leaves, `sentFiles` goes with
   * it, and the database stays.
   */
  describe('by the identity a send recorded', () => {
    const DEVICE = 'kindle:Kindle'
    const OLD = 'Zxq Old Title'
    // 9 characters, so the fixture's NUL padding to a 4-byte boundary is real
    const U1 = 'ident-one'
    const U2 = 'ident-two'

    /** A copy on the device as a send left it: named and titled for the title it had then. */
    async function sentCopy(
      relPath: string,
      uuid: string | undefined,
      title: string = OLD
    ): Promise<void> {
      await putOnDevice('Kindle', relPath, mobiFile({ title, uuid, cdetype: 'EBOK' }))
    }

    /** Unplug and replug the same volume: the connection's state goes, the files and the database stay. */
    async function restart(): Promise<void> {
      const aside = mkdtempSync(join(tmpdir(), 'musaeum-aside-'))
      renameSync(join(volumes, 'Kindle'), join(aside, 'Kindle'))
      await poll()
      expect(getConnectedDevices()).toEqual([])
      renameSync(join(aside, 'Kindle'), join(volumes, 'Kindle'))
      rmSync(aside, { recursive: true, force: true })
      await poll()
    }

    it('finds a book retitled after its send, across a restart (AC1)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      insertBook(makeBook('a', 'Zxq New Title'))
      noteSentFile(DEVICE, 'a', `${OLD}.azw3`)
      putBookDeviceIdentity('a', U1, 'sent')
      await poll()
      expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])

      await restart()

      // The in-memory receipt is gone with the connection; the identity is not
      expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])
    })

    it('without a receipt, the same restart loses the book (the behaviour this closes)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      insertBook(makeBook('a', 'Zxq New Title'))
      noteSentFile(DEVICE, 'a', `${OLD}.azw3`)
      await poll()
      expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])

      await restart()

      expect(getOnDeviceBookIds(DEVICE)).toEqual([])
    })

    it('reaches the cover pass and removal through the one match rule (AC2)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      insertBook(makeBook('a', 'Zxq New Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      await poll()

      expect(deviceFileOwners(DEVICE).map((o) => [o.path, o.bookId])).toEqual([
        [devicePath(`${OLD}.azw3`), 'a']
      ])

      expect(await removeBookFromDevice('a', DEVICE)).toEqual({ removed: 1 })
      expect(await existsOnDevice(`${OLD}.azw3`)).toBe(false)
    })

    it('credits neither of two books that both hold a receipt for one 113 (AC3)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      insertBook(makeBook('a', 'Zxq New Title'))
      insertBook(makeBook('b', 'Zxq Other Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      putBookDeviceIdentity('b', U1, 'sent')
      await poll()

      expect(getOnDeviceBookIds(DEVICE)).toEqual([])
      expect(deviceFileOwners(DEVICE)).toEqual([])
      await expect(removeBookFromDevice('a', DEVICE)).rejects.toThrow(/is not on/)
      await expect(removeBookFromDevice('b', DEVICE)).rejects.toThrow(/is not on/)
      expect(await existsOnDevice(`${OLD}.azw3`)).toBe(true)
    })

    it('credits the one that was sent when its duplicate never was (AC4)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      insertBook(makeBook('a', 'Zxq New Title'))
      insertBook(makeBook('b', 'Zxq Other Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      await poll()

      expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])
    })

    it('does not treat a 113 shared by books with different titles as an identity (AC5)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      await sentCopy('Zxq Some Other Book.azw3', U1, 'Zxq Some Other Book')
      insertBook(makeBook('a', 'Zxq New Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      await poll()

      expect(getOnDeviceBookIds(DEVICE)).toEqual([])
      await expect(removeBookFromDevice('a', DEVICE)).rejects.toThrow(/is not on/)
      expect(await existsOnDevice(`${OLD}.azw3`)).toBe(true)
      expect(await existsOnDevice('Zxq Some Other Book.azw3')).toBe(true)
    })

    it('credits, and removal takes, byte-identical duplicates sharing one 113 (AC5)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      await sentCopy(`copies/${OLD}.mobi`, U1)
      insertBook(makeBook('a', 'Zxq New Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      await poll()

      expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])
      expect(await removeBookFromDevice('a', DEVICE)).toEqual({ removed: 2 })
      expect(await existsOnDevice(`${OLD}.azw3`)).toBe(false)
      expect(await existsOnDevice(`copies/${OLD}.mobi`)).toBe(false)
    })

    it('answers from the identity sent, not from whatever the library file carries now (AC6)', async () => {
      // The library's file was replaced after the send: it carries U2 today, but
      // what went onto the device — and what the receipt says — is U1
      await sentCopy(`${OLD}.azw3`, U1)
      await sentCopy('Zxq Another Copy.azw3', U2, 'Zxq Another Copy')
      insertBook(makeBook('a', 'Zxq New Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      await poll()

      expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])
      expect(deviceFileOwners(DEVICE).map((o) => o.path)).toEqual([devicePath(`${OLD}.azw3`)])
      expect(await removeBookFromDevice('a', DEVICE)).toEqual({ removed: 1 })
      expect(await existsOnDevice('Zxq Another Copy.azw3')).toBe(true)
    })

    it('never credits a file that carries no 113, whatever a book’s receipt says (AC7)', async () => {
      await sentCopy(`${OLD}.azw3`, undefined)
      insertBook(makeBook('a', 'Zxq New Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      // An empty receipt is unrepresentable, so it cannot be what matches this
      putBookDeviceIdentity('a', '', 'sent')
      await poll()

      expect(getOnDeviceBookIds(DEVICE)).toEqual([])
    })

    it('matches a NUL-padded device value against the unpadded receipt (AC10)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      insertBook(makeBook('a', 'Zxq New Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      await poll()

      // The premise: the device value really is stored padded
      const cached = getDeviceFileIdentities([devicePath(`${OLD}.azw3`)]).get(
        devicePath(`${OLD}.azw3`)
      )
      expect(cached?.uuid).toBe('ident-one\u0000\u0000\u0000')
      expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])
    })

    it('stops crediting a file the device no longer holds (AC11)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      insertBook(makeBook('a', 'Zxq New Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      await poll()
      expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])

      rmSync(join(volumes, 'Kindle/documents', `${OLD}.azw3`))
      await poll()

      expect(getOnDeviceBookIds(DEVICE)).toEqual([])
    })

    it('does not let a removal take a file the device lost before the header cache caught up (AC11)', async () => {
      await sentCopy(`${OLD}.azw3`, U1)
      insertBook(makeBook('a', 'Zxq New Title'))
      putBookDeviceIdentity('a', U1, 'sent')
      await poll()

      // Gone from the volume, and no poll has pruned the cached header yet: the
      // removal's own rescan is what has to decide the file no longer exists
      rmSync(join(volumes, 'Kindle/documents', `${OLD}.azw3`))

      await expect(removeBookFromDevice('a', DEVICE)).rejects.toThrow(/is not on/)
    })

    it('adds no read of the device or the share to a connect where every file matched by name (AC9)', async () => {
      await putOnDevice(
        'Kindle',
        'Zxq Plain Book.azw3',
        mobiFile({ title: 'Zxq Plain Book', uuid: U1 })
      )
      await putOnDevice('Kindle', 'Zxq Second Book.azw3', mobiFile({ title: 'Zxq Second Book' }))
      insertBook(makeBook('a', 'Zxq Plain Book'))
      insertBook(makeBook('b', 'Zxq Second Book'))
      putBookDeviceIdentity('a', U1, 'sent')
      putBookDeviceIdentity('c', 'ident-unplaced', 'sent')

      await poll()
      // One header open per device file, as before this arm existed
      expect(opens).toBe(2)
      expect(getOnDeviceBookIds(DEVICE)).toEqual(['a', 'b'])

      // …and asking again, three ways, opens nothing at all
      deviceFileOwners(DEVICE)
      getOnDeviceBookIds(DEVICE)
      await removeBookFromDevice('b', DEVICE)
      expect(opens).toBe(2)
    })

    describe('the backfill pass', () => {
      const AUTH = 'Zxq Author'
      // Full-length identities: a cover entry is named from the raw value, so a
      // padded 9-character one would put NULs in the name this test spells out
      const BIG1 = '5f8e82e4-671f-46b8-9d7c-808c2755dc8b'
      const BIG2 = '1b3e27dc-8ba1-4c74-9920-838a02c3c444'
      const ENTRY_BIG1 = 'thumbnail_5f8e82e4-671f-46b8-9d7c-808c2755dc8b_EBOK_portrait.jpg'

      let share: string
      let shareCalls: string[]
      let log: { mock: { calls: unknown[][] } }

      beforeEach(() => {
        share = mkdtempSync(join(tmpdir(), 'musaeum-share-'))
        shareCalls = []
        vi.mocked(nas.getLibraryRoot).mockReturnValue(share)
        const onShare = (p: unknown): boolean => String(p).startsWith(share)
        const open = fs.open
        const readdir = fs.readdir as unknown as (p: unknown, o?: unknown) => Promise<unknown>
        const stat = fs.stat as unknown as (p: unknown, o?: unknown) => Promise<unknown>
        vi.spyOn(fs, 'open').mockImplementation(((p: never, flags?: never) => {
          if (onShare(p)) shareCalls.push(`open ${String(p)}`)
          return open(p, flags)
        }) as typeof fs.open)
        vi.spyOn(fs, 'readdir').mockImplementation(((p: never, o?: never) => {
          if (onShare(p)) shareCalls.push(`readdir ${String(p)}`)
          return readdir(p, o)
        }) as typeof fs.readdir)
        vi.spyOn(fs, 'stat').mockImplementation(((p: never, o?: never) => {
          if (onShare(p)) shareCalls.push(`stat ${String(p)}`)
          return stat(p, o)
        }) as typeof fs.stat)
        log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      })

      afterEach(() => {
        rmSync(share, { recursive: true, force: true })
      })

      /** A retitled book that was sent as azw3, with its library file carrying `uuid`. */
      async function sentBook(id: string, title: string, uuid: string | null): Promise<void> {
        insertBook({
          ...makeBook(id, title),
          author: AUTH,
          formats: ['epub', 'azw3'],
          fileSizeBytes: 1000,
          coverFullPath: 'cover_full.jpg'
        })
        const dir = join(share, 'books', id)
        await fs.mkdir(dir, { recursive: true })
        await fs.writeFile(
          join(dir, 'whatever it was renamed to.azw3'),
          mobiFile({ title: OLD, author: AUTH, uuid: uuid ?? undefined, cdetype: 'EBOK' })
        )
        await fs.writeFile(join(dir, 'cover_full.jpg'), 'not an image — the codec is swapped')
        logDeviceTransfer(id, DEVICE, 'Kindle', 'azw3')
      }

      /** A copy as the device holds it: the title and author it was sent with. */
      async function deviceCopy(relPath: string, uuid: string, title: string = OLD): Promise<void> {
        await putOnDevice(
          'Kindle',
          relPath,
          mobiFile({ title, author: AUTH, uuid, cdetype: 'EBOK' })
        )
      }

      const lines = (needle: string): string[] =>
        log.mock.calls.map(([m]) => String(m)).filter((m) => m.includes(needle))
      const backfills = (): string[] => lines('backfill on')

      /** Let whatever is still running settle, for an assertion that nothing happened. */
      async function quiet(): Promise<void> {
        await new Promise((r) => setTimeout(r, 60))
        await poll()
      }

      const sources = (): [string, string][] =>
        (
          getDb().prepare('SELECT book_id, source FROM book_device_identity').all() as {
            book_id: string
            source: string
          }[]
        ).map((r) => [r.book_id, r.source])

      it('reads the retitled book’s stray copy as the book’s, and removal takes both (AC1, AC7)', async () => {
        await sentBook('a', 'Zxq New Title', U1)
        // The Nerd Reich's shape: two byte-identical copies, one under each title
        await deviceCopy(`${OLD}.azw3`, U1)
        await deviceCopy('Zxq New Title.azw3', U1)
        // The share is away for the first connect
        vi.mocked(nas.isOnline).mockReturnValue(false)

        await poll()
        await quiet()

        // Before: present by the filename arm alone, and removal would take one file
        expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])
        expect(deviceFileOwners(DEVICE).map((o) => o.path)).toEqual([
          devicePath('Zxq New Title.azw3')
        ])
        // An offline NAS reads nothing and records nothing, and the pass is not done
        expect(shareCalls).toEqual([])
        expect(backfills()).toEqual([])
        expect(sources()).toEqual([])
        expect(getBackfillExamined([devicePath(`${OLD}.azw3`)])).toEqual([])

        // The share comes back; the next run of the header pass is what retries it
        vi.mocked(nas.isOnline).mockReturnValue(true)
        await putOnDevice('Kindle', 'Zxq Unrelated.pdf')
        await poll()
        await vi.waitFor(() => expect(backfills()).toHaveLength(1))

        expect(sources()).toEqual([['a', 'backfill']])
        expect(
          deviceFileOwners(DEVICE)
            .map((o) => o.path)
            .sort()
        ).toEqual([devicePath('Zxq New Title.azw3'), devicePath(`${OLD}.azw3`)])
        expect(await removeBookFromDevice('a', DEVICE)).toEqual({ removed: 2 })
        expect(await existsOnDevice(`${OLD}.azw3`)).toBe(false)
        expect(await existsOnDevice('Zxq New Title.azw3')).toBe(false)
        expect(await existsOnDevice('Zxq Unrelated.pdf')).toBe(true)
      })

      it('turns a book that read absent into one that is present, with no send on record (AC2)', async () => {
        await sentBook('a', 'Zxq New Title', U1)
        await deviceCopy(`${OLD}.azw3`, U1)

        await poll()
        await vi.waitFor(() => expect(backfills()).toHaveLength(1))

        expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])
        expect(sources()).toEqual([['a', 'backfill']])
        // …and not through the in-memory receipt: it is the identity that finds it
        // again after the connection ends
        await restart()
        expect(getOnDeviceBookIds(DEVICE)).toEqual(['a'])
      })

      it('leaves a file the match rule already credits alone, and reads nothing for it (AC10)', async () => {
        await sentBook('a', 'Zxq New Title', U1)
        // Named for A's title: the filename arm owns it, whatever it carries inside
        await deviceCopy('Zxq New Title.azw3', U1)

        await poll()
        await vi.waitFor(() => expect(backfills()).toHaveLength(1))

        expect(shareCalls).toEqual([])
        expect(backfills()[0]).toContain('0 orphans')
        expect(sources()).toEqual([])
      })

      it('credits neither of a backfilled and a sent receipt on one 113 (AC12)', async () => {
        await sentBook('a', 'Zxq New Title', null)
        await sentBook('b', 'Zxq Other Title', null)
        await deviceCopy(`${OLD}.azw3`, U1)
        putBookDeviceIdentity('a', U1, 'backfill')
        putBookDeviceIdentity('b', U1, 'sent')

        await poll()
        await quiet()

        expect(getOnDeviceBookIds(DEVICE)).toEqual([])
        expect(deviceFileOwners(DEVICE)).toEqual([])
        await expect(removeBookFromDevice('a', DEVICE)).rejects.toThrow(/is not on/)
        await expect(removeBookFromDevice('b', DEVICE)).rejects.toThrow(/is not on/)
        expect(await existsOnDevice(`${OLD}.azw3`)).toBe(true)
      })

      it('applies the placeholder guard to a backfilled 113 like any other (AC12)', async () => {
        await sentBook('a', 'Zxq New Title', null)
        await deviceCopy(`${OLD}.azw3`, U1)
        await deviceCopy('Zxq Some Other Book.azw3', U1, 'Zxq Some Other Book')
        putBookDeviceIdentity('a', U1, 'backfill')

        await poll()
        await quiet()

        expect(getOnDeviceBookIds(DEVICE)).toEqual([])
        await expect(removeBookFromDevice('a', DEVICE)).rejects.toThrow(/is not on/)
        expect(await existsOnDevice(`${OLD}.azw3`)).toBe(true)
      })

      describe('when it runs (AC16)', () => {
        it('is not run by the poll, and is run once per connection', async () => {
          await sentBook('a', 'Zxq New Title', U1)
          await deviceCopy(`${OLD}.azw3`, U1)
          vi.mocked(nas.isOnline).mockReturnValue(false)
          await poll()
          await quiet()
          vi.mocked(nas.isOnline).mockReturnValue(true)

          // A poll that finds the same file set: the poll reads nothing, so the
          // pass that was waiting for the share does not start from it
          await poll()
          await quiet()
          expect(backfills()).toEqual([])
          expect(shareCalls).toEqual([])

          // A changed file set is what runs the header pass, and the pass behind it
          await putOnDevice('Kindle', 'Zxq Unrelated.pdf')
          await poll()
          await vi.waitFor(() => expect(backfills()).toHaveLength(1))

          // …and a later change in the same connection does not run it again
          await putOnDevice('Kindle', 'Zxq Another Unrelated.pdf')
          await poll()
          await quiet()
          expect(backfills()).toHaveLength(1)

          // A reconnect is a new connection
          await restart()
          await vi.waitFor(() => expect(backfills()).toHaveLength(2))
        })
      })

      describe('the cover pass behind it (AC17)', () => {
        it('names the newly attributed file’s entry in the same connect', async () => {
          await sentBook('a', 'Zxq New Title', BIG1)
          await deviceCopy(`${OLD}.azw3`, BIG1)
          const entries = (): Promise<string[]> =>
            realFs
              .readdir(join(volumes, 'Kindle', 'system', 'thumbnails'))
              .catch((): string[] => [])

          await poll()
          await vi.waitFor(() => expect(backfills()).toHaveLength(1))

          await vi.waitFor(async () => expect(await entries()).toEqual([ENTRY_BIG1]))
        })

        it('makes no extra cover pass when nothing was written', async () => {
          // A is present by name (so the cover pass has an owner and logs), and
          // the stray file carries a 113 the library file does not
          await sentBook('a', 'Zxq New Title', BIG2)
          await deviceCopy('Zxq New Title.azw3', BIG1)
          await deviceCopy(`${OLD}.azw3`, BIG1)

          await poll()
          await vi.waitFor(() => expect(backfills()).toHaveLength(1))
          await quiet()

          expect(sources()).toEqual([])
          expect(lines('covers on')).toHaveLength(1)
        })
      })

      it('forgets the examined pairs of files the device no longer holds (AC18)', async () => {
        await sentBook('a', 'Zxq New Title', BIG2)
        await deviceCopy('Zxq Keep.azw3', BIG1)
        await deviceCopy('Zxq Gone.azw3', BIG1)
        const keep = devicePath('Zxq Keep.azw3')
        const gone = devicePath('Zxq Gone.azw3')
        const pair = (path: string): Parameters<typeof putBackfillExamined>[0][0] => ({
          path,
          bookId: 'a',
          size: 1,
          mtimeMs: 1,
          bookStamp: '1|azw3',
          outcome: 'mismatch'
        })
        putBackfillExamined([pair(keep), pair(gone)])
        await poll()
        await vi.waitFor(() => expect(backfills()).toHaveLength(1))
        expect(getBackfillExamined([keep, gone])).toHaveLength(2)

        rmSync(join(volumes, 'Kindle/documents', 'Zxq Gone.azw3'))
        await poll()
        await quiet()

        expect(getBackfillExamined([gone])).toEqual([])
        expect(getBackfillExamined([keep]).map((r) => r.path)).toEqual([keep])
      })
    })
  })

  describe('a Kobo', () => {
    const KOBO_ROOT = '/Volumes/KOBOeReader/'

    /** Write a file under the Kobo's Musaeum/ folder. */
    async function putOnKobo(relPath: string, contents: string | Buffer = 'x'): Promise<void> {
      const full = join(volumes, 'KOBOeReader', 'Musaeum', relPath)
      await fs.mkdir(join(full, '..'), { recursive: true })
      await fs.writeFile(full, contents)
    }

    /** A volume carrying a `.kobo/` directory, mounted. */
    async function plugKobo(volume = 'KOBOeReader', free = 13_000_000_000): Promise<void> {
      await fs.mkdir(join(volumes, volume, '.kobo'), { recursive: true })
      mountVolume(volume, free)
    }

    it('is announced as kind kobo, named Kobo, with its own free space', async () => {
      await plugKobo()

      await poll()

      expect(getConnectedDevices()).toEqual([
        {
          id: 'kobo:KOBOeReader',
          kind: 'kobo',
          name: 'Kobo',
          mountPath: '/Volumes/KOBOeReader',
          freeBytes: 13_000_000_000
        }
      ])
    })

    it('a renamed Kobo keeps its volume name', async () => {
      await plugKobo('Ada’s Kobo')

      await poll()

      expect(getConnectedDevices()).toMatchObject([{ id: 'kobo:Ada’s Kobo', name: 'Ada’s Kobo' }])
    })

    it('a bare KOBOeReader directory, or one whose .kobo is a file, is not a device', async () => {
      await fs.mkdir(join(volumes, 'KOBOeReader'), { recursive: true })
      await fs.mkdir(join(volumes, 'Other'), { recursive: true })
      await fs.writeFile(join(volumes, 'Other', '.kobo'), 'x')

      await poll()

      expect(getConnectedDevices()).toEqual([])
    })

    it('a volume carrying both .kobo/ and the Kindle signature is a Kobo', async () => {
      await plugKobo('Both')
      await fs.mkdir(join(volumes, 'Both', 'documents'), { recursive: true })
      await fs.mkdir(join(volumes, 'Both', 'system'), { recursive: true })

      await poll()

      expect(getConnectedDevices()).toMatchObject([{ id: 'kobo:Both', kind: 'kobo' }])
    })

    it('presence reads Musaeum/ only', async () => {
      await plugKobo()
      insertBook(makeBook('a', 'The Fixture Codex'))
      insertBook(makeBook('b', 'The Fixture Almanac'))
      await putOnKobo('The Fixture Codex.epub')
      // A book at the volume root and one under .kobo/ are not the app's to credit
      await fs.writeFile(join(volumes, 'KOBOeReader', 'The Fixture Almanac.epub'), 'x')
      await fs.writeFile(join(volumes, 'KOBOeReader', '.kobo', 'The Fixture Almanac.epub'), 'x')

      await poll()

      expect(getOnDeviceBookIds('kobo:KOBOeReader')).toEqual(['a'])
    })

    it('a Kobo connect opens no file and runs no background pass', async () => {
      await plugKobo()
      insertBook(makeBook('a', 'The Fixture Codex'))
      await putOnKobo(
        'The Fixture Codex.mobi',
        mobiFile({ title: 'The Fixture Codex', uuid: 'abcdefghi' })
      )

      await poll()

      expect(getOnDeviceBookIds('kobo:KOBOeReader')).toEqual(['a'])
      expect(opens).toBe(0)
      await expect(
        realFs.stat(join(volumes, 'KOBOeReader', 'system', 'thumbnails'))
      ).rejects.toThrow()
    })

    it('nothing under .kobo/ is read', async () => {
      await plugKobo()
      await fs.writeFile(join(volumes, 'KOBOeReader', '.kobo', 'version'), 'N000000000000,x')
      await fs.writeFile(join(volumes, 'KOBOeReader', '.kobo', 'KoboReader.sqlite'), 'x')
      await putOnKobo('The Fixture Codex.epub')
      const touched: string[] = []
      for (const call of ['readdir', 'open', 'readFile'] as const) {
        const shim = fs[call] as unknown as (p: PathLike, ...rest: unknown[]) => Promise<unknown>
        vi.spyOn(fs, call as 'readdir').mockImplementation(((p: PathLike, ...rest: unknown[]) => {
          touched.push(`${call} ${String(p)}`)
          return shim(p, ...rest)
        }) as never)
      }
      const stats: string[] = []
      const statShim = fs.stat as unknown as (p: PathLike, ...rest: unknown[]) => Promise<Stats>
      vi.spyOn(fs, 'stat').mockImplementation(((p: PathLike, ...rest: unknown[]) => {
        stats.push(String(p))
        return statShim(p, ...rest)
      }) as never)

      await poll()
      await poll()

      expect(getConnectedDevices()).toHaveLength(1)
      expect(touched.filter((c) => c.includes(`${KOBO_ROOT}.kobo`))).toEqual([])
      expect(stats.filter((p) => p.startsWith(`${KOBO_ROOT}.kobo/`))).toEqual([])
      expect(stats).toContain(`${KOBO_ROOT}.kobo`)
    })

    /** Whether a file is there on the fake Kobo volume (not the walk tests' `exists`). */
    async function existsOnKobo(relPath: string): Promise<boolean> {
      return realFs
        .stat(join(volumes, 'KOBOeReader', relPath))
        .then(() => true)
        .catch(() => false)
    }

    /** The layout a removal must stay inside: one book in Musaeum/, bystanders everywhere else. */
    async function laydownKobo(): Promise<void> {
      await plugKobo()
      insertBook(makeBook('a', 'The Fixture Codex'))
      await putOnKobo('The Fixture Codex.epub')
      await putOnKobo('._The Fixture Codex.epub')
      await putOnKobo('The Fixture Codex.sdr/The Fixture Codex.sdr.json')
      const root = join(volumes, 'KOBOeReader')
      await fs.writeFile(join(root, 'The Fixture Codex.epub'), 'x')
      await fs.writeFile(join(root, '.kobo', 'KoboReader.sqlite'), 'x')
      await fs.mkdir(join(root, '.kobo-images', '1', '2'), { recursive: true })
      await fs.writeFile(join(root, '.kobo-images', '1', '2', 'x - N3_FULL.parsed'), 'x')
    }

    async function expectBystandersSurvived(): Promise<void> {
      expect(await existsOnKobo('Musaeum/The Fixture Codex.epub')).toBe(false)
      expect(await existsOnKobo('Musaeum/._The Fixture Codex.epub')).toBe(false)
      expect(await existsOnKobo('The Fixture Codex.epub')).toBe(true)
      expect(await existsOnKobo('.kobo/KoboReader.sqlite')).toBe(true)
      expect(await existsOnKobo('.kobo-images/1/2/x - N3_FULL.parsed')).toBe(true)
      expect(await existsOnKobo('Musaeum/The Fixture Codex.sdr')).toBe(true)
    }

    it('removing a book deletes its Musaeum/ file and its ._ sibling, and nothing else', async () => {
      await laydownKobo()
      await poll()

      expect(await removeBookFromDevice('a', 'kobo:KOBOeReader')).toEqual({ removed: 1 })

      await expectBystandersSurvived()
    })

    it('bulk removal on a Kobo stays inside Musaeum/', async () => {
      await laydownKobo()
      await poll()

      const result = await removeBooksFromDevice(['a'], 'kobo:KOBOeReader')

      expect(result).toEqual({ removed: ['a'], failed: [] })
      await expectBystandersSurvived()
    })

    it('a path outside Musaeum/ is refused even when handed in directly', async () => {
      // `/Volumes` here is rehomed to the temp stand-in by `mountVolumesStandIn`,
      // so the literal path below never reaches the real device
      await plugKobo()
      const db = join(volumes, 'KOBOeReader', '.kobo', 'KoboReader.sqlite')
      await fs.writeFile(db, 'x')

      expect(
        await removeFilesAt(
          '/Volumes/KOBOeReader',
          ['/Volumes/KOBOeReader/.kobo/KoboReader.sqlite'],
          'kobo'
        )
      ).toBe(0)

      expect(await existsOnKobo('.kobo/KoboReader.sqlite')).toBe(true)
    })

    it('a Kindle and a Kobo together', async () => {
      await plugKobo()
      mountVolume('Kindle', 8_000_000_000)
      insertBook(makeBook('a', 'The Fixture Codex'))
      insertBook(makeBook('b', 'The Fixture Almanac'))
      await putOnDevice(
        'Kindle',
        'The Fixture Codex.mobi',
        mobiFile({ title: 'The Fixture Codex', uuid: 'abcdefghi' })
      )
      await putOnKobo('The Fixture Almanac.epub')
      // A MOBI under the Kobo too: the Kindle's pass would read it if the kind guard slipped
      await putOnKobo(
        'The Fixture Gazetteer.mobi',
        mobiFile({ title: 'The Fixture Gazetteer', uuid: 'zyxwvutsr' })
      )
      const spy = vi.spyOn(events, 'broadcast')

      await poll()

      expect(
        getConnectedDevices()
          .map((d) => d.id)
          .sort()
      ).toEqual(['kindle:Kindle', 'kobo:KOBOeReader'])
      expect(getOnDeviceBookIds('kindle:Kindle')).toEqual(['a'])
      expect(getOnDeviceBookIds('kobo:KOBOeReader')).toEqual(['b'])
      expect(opens).toBeGreaterThan(0)
      // Every open was the Kindle's own header read; none reached the Kobo
      expect(openedPaths.length).toBe(opens)
      expect(openedPaths.filter((p) => p.startsWith('/Volumes/KOBOeReader/'))).toEqual([])
      expect(openedPaths.every((p) => p.startsWith('/Volumes/Kindle/'))).toBe(true)

      rmSync(join(volumes, 'KOBOeReader'), { recursive: true, force: true })
      await poll()

      expect(spy).toHaveBeenCalledWith('deviceDisconnected', 'kobo:KOBOeReader')
      expect(getConnectedDevices().map((d) => d.id)).toEqual(['kindle:Kindle'])
    })
  })
})
