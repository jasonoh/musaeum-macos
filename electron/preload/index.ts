import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { MusaeumAPI, IPCResult, Unsubscribe } from '@shared/api.types'
import { EVENT_CHANNELS } from '@shared/api.types'

/** Unwrap the IPCResult envelope — rejects with the handler's error message. */
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, ...args)) as IPCResult<T>
  if (!result.success) throw new Error(result.error)
  return result.data
}

function listen<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  const handler = (_e: Electron.IpcRendererEvent, payload: T) => cb(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: MusaeumAPI = {
  library: {
    getBooks: (filters) => invoke('library:getBooks', filters),
    getBook: (id) => invoke('library:getBook', id),
    searchBooks: (query, sort, scope) => invoke('library:searchBooks', query, sort, scope),
    updateBook: (id, updates) => invoke('library:updateBook', id, updates),
    getFieldOverrides: (id) => invoke('library:getFieldOverrides', id),
    releaseFieldOverride: (id, field) => invoke('library:releaseFieldOverride', id, field),
    deleteBook: (id) => invoke('library:deleteBook', id),
    deleteBooks: (ids) => invoke('library:deleteBooks', ids),
    bulkEdit: (ids, ops) => invoke('library:bulkEdit', ids, ops),
    cancelBulkEdit: () => invoke('library:cancelBulkEdit'),
    deleteFormats: (id, formats) => invoke('library:deleteFormats', id, formats),
    getFacets: (scope) => invoke('library:getFacets', scope),
    refreshLibrary: () => invoke('library:refreshLibrary'),
    rebuildCatalog: () => invoke('library:rebuildCatalog'),
    cancelRefresh: () => invoke('library:cancelRefresh')
  },
  shelves: {
    list: () => invoke('shelves:list'),
    forBook: (bookId) => invoke('shelves:forBook', bookId),
    create: (name, bookIds, kind) => invoke('shelves:create', name, bookIds, kind),
    rename: (id, name) => invoke('shelves:rename', id, name),
    delete: (id) => invoke('shelves:delete', id),
    addBooks: (id, bookIds) => invoke('shelves:addBooks', id, bookIds),
    removeBooks: (id, bookIds) => invoke('shelves:removeBooks', id, bookIds),
    restoreBooks: (id, memberships) => invoke('shelves:restoreBooks', id, memberships),
    move: (id, bookIds, placement) => invoke('shelves:move', id, bookIds, placement),
    onChanged: (cb) => listen(EVENT_CHANNELS.shelvesChanged, () => cb())
  },
  import: {
    addFiles: (filePaths) => invoke('import:addFiles', filePaths),
    fromDialog: () => invoke('import:fromDialog'),
    getImportProgress: (jobId) => invoke('import:getImportProgress', jobId),
    resolveDuplicate: (jobId, decision) => invoke('import:resolveDuplicate', jobId, decision)
  },
  metadata: {
    getConflictQueue: () => invoke('metadata:getConflictQueue'),
    resolveConflict: (conflictId, choices) =>
      invoke('metadata:resolveConflict', conflictId, choices),
    dismissConflict: (conflictId) => invoke('metadata:dismissConflict', conflictId),
    rehydrateBook: (bookId) => invoke('metadata:rehydrateBook', bookId),
    rehydrateBooks: (bookIds) => invoke('metadata:rehydrateBooks', bookIds),
    cancelRehydrate: () => invoke('metadata:cancelRehydrate'),
    coverPreviews: (urls) => invoke('metadata:coverPreviews', urls),
    coverCandidates: (bookId) => invoke('metadata:coverCandidates', bookId),
    searchCovers: (bookId) => invoke('metadata:searchCovers', bookId),
    setCover: (bookId, choice) => invoke('metadata:setCover', bookId, choice),
    // The upload's dialog is the main process's (D6-a), so this carries a bookId
    // and nothing else: the file path the dialog chose is written there and never
    // travels back. The channel spelling here and the handler's must match —
    // they are the same string read by two processes.
    chooseCoverFromFile: (bookId) => invoke('metadata:chooseCoverFromFile', bookId)
  },
  devices: {
    getConnectedDevices: () => invoke('devices:getConnectedDevices'),
    sendToDevice: (bookId, deviceId) => invoke('devices:sendToDevice', bookId, deviceId),
    getTransferProgress: (jobId) => invoke('devices:getTransferProgress', jobId),
    exportToAppleBooks: (bookId) => invoke('devices:exportToAppleBooks', bookId),
    getOnDeviceBookIds: (deviceId) => invoke('devices:getOnDeviceBookIds', deviceId),
    removeFromDevice: (bookId, deviceId) => invoke('devices:removeFromDevice', bookId, deviceId),
    removeBooksFromDevice: (bookIds, deviceId) =>
      invoke('devices:removeBooksFromDevice', bookIds, deviceId)
  },
  nas: {
    getStatus: () => invoke('nas:getStatus'),
    reconnect: () => invoke('nas:reconnect'),
    setLibraryRoot: (path) => invoke('nas:setLibraryRoot', path),
    // `locateAt` is the hint the *Locate Library Folder…* path passes (D6): the
    // root that went missing, which the handler resolves to its nearest
    // surviving ancestor. Slice 1 wired the handler and left this line to the
    // slice that adds the button — this one.
    chooseLibraryRoot: (locateAt) => invoke('nas:chooseLibraryRoot', locateAt)
  },
  settings: {
    get: () => invoke('settings:get'),
    save: (updates) => invoke('settings:save', updates),
    testGoogleBooksKey: (request) => invoke('settings:testGoogleBooksKey', request),
    chooseExecutable: (kind) => invoke('settings:chooseExecutable', kind),
    getPythonEnv: () => invoke('settings:getPythonEnv'),
    setUpPythonEnv: () => invoke('settings:setUpPythonEnv')
  },
  migration: {
    scanCalibreLibrary: (path) => invoke('migration:scanCalibreLibrary', path),
    startMigration: (options) => invoke('migration:startMigration', options),
    startPdfTopUp: (calibrePath) => invoke('migration:startPdfTopUp', calibrePath),
    getMigrationProgress: (jobId) => invoke('migration:getMigrationProgress', jobId),
    confirmCutover: () => invoke('migration:confirmCutover'),
    chooseCalibrePath: () => invoke('migration:chooseCalibrePath'),
    chooseTargetFolder: () => invoke('migration:chooseTargetFolder')
  },
  files: {
    // File.path was removed from Electron's renderer; resolving paths from
    // dropped File objects must happen here in the preload
    getPathForFile: (file) => webUtils.getPathForFile(file),
    revealBook: (bookId, format) => invoke('files:revealBook', bookId, format),
    openBookFile: (bookId, format) => invoke('files:openBookFile', bookId, format)
  },
  reader: {
    saveProgress: (report) => invoke('reader:saveProgress', report),
    reflow: (bookId) => invoke('reader:reflow', bookId)
  },
  annotations: {
    list: (bookId, format) => invoke('annotations:list', bookId, format),
    create: (input) => invoke('annotations:create', input),
    update: (bookId, id, note, format) => invoke('annotations:update', bookId, id, note, format),
    remove: (bookId, id, format) => invoke('annotations:remove', bookId, id, format)
  },
  tts: {
    status: () => invoke('tts:status'),
    warm: (request) => invoke('tts:warm', request),
    synthesize: (request) => invoke('tts:synthesize', request),
    preview: (request) => invoke('tts:preview', request),
    downloadModel: () => invoke('tts:downloadModel'),
    cancelDownload: () => invoke('tts:cancelDownload')
  },
  lexicon: {
    list: () => invoke('lexicon:list'),
    save: (input) => invoke('lexicon:save', input),
    remove: (word) => invoke('lexicon:remove', word)
  },
  ai: {
    getStatus: () => invoke('ai:getStatus'),
    ask: (request) => invoke('ai:ask', request),
    cancel: (requestId) => invoke('ai:cancel', requestId),
    test: (request) => invoke('ai:test', request),
    getFigures: () => invoke('ai:getFigures'),
    fetchFigures: () => invoke('ai:fetchFigures'),
    getBookThreshold: () => invoke('ai:getBookThreshold')
  },
  theme: {
    get: () => invoke('theme:get'),
    set: (id) => invoke('theme:set', id),
    importPaths: (paths) => invoke('theme:importPaths', paths),
    importFromDialog: () => invoke('theme:importFromDialog'),
    scanFolder: () => invoke('theme:scanFolder'),
    openFolder: () => invoke('theme:openFolder')
  },
  on: {
    nasStatusChanged: (cb) => listen(EVENT_CHANNELS.nasStatusChanged, cb),
    deviceConnected: (cb) => listen(EVENT_CHANNELS.deviceConnected, cb),
    deviceDisconnected: (cb) => listen(EVENT_CHANNELS.deviceDisconnected, cb),
    deviceChanged: (cb) => listen(EVENT_CHANNELS.deviceChanged, cb),
    importProgress: (cb) => listen(EVENT_CHANNELS.importProgress, cb),
    conflictQueueUpdated: (cb) => listen(EVENT_CHANNELS.conflictQueueUpdated, cb),
    transferProgress: (cb) => listen(EVENT_CHANNELS.transferProgress, cb),
    libraryChanged: (cb) => listen(EVENT_CHANNELS.libraryChanged, () => cb()),
    catalogRebuildProgress: (cb) => listen(EVENT_CHANNELS.catalogRebuildProgress, cb),
    bulkHydrateProgress: (cb) => listen(EVENT_CHANNELS.bulkHydrateProgress, cb),
    bulkEditProgress: (cb) => listen(EVENT_CHANNELS.bulkEditProgress, cb),
    deviceContentsChanged: (cb) => listen(EVENT_CHANNELS.deviceContentsChanged, cb),
    menuCommand: (cb) => listen(EVENT_CHANNELS.menuCommand, cb),
    pythonEnvProgress: (cb) => listen(EVENT_CHANNELS.pythonEnvProgress, cb),
    themeChanged: (cb) => listen(EVENT_CHANNELS.themeChanged, cb),
    aiChunk: (cb) => listen(EVENT_CHANNELS.aiChunk, cb),
    aiDone: (cb) => listen(EVENT_CHANNELS.aiDone, cb),
    aiError: (cb) => listen(EVENT_CHANNELS.aiError, cb),
    reflowProgress: (cb) => listen(EVENT_CHANNELS.reflowProgress, cb),
    ttsModelProgress: (cb) => listen(EVENT_CHANNELS.ttsModelProgress, cb)
  }
}

contextBridge.exposeInMainWorld('Musaeum', api)
