import { containsKnownSecretMaterial } from '../redaction/index.js';
import type { WorkspaceTab } from '../domain/index.js';
import { IpcChannels, IpcEvents, type MongoGDesktopApi } from './index.js';

// All workspace writes, including resize and shutdown, pass through this bridge.
// Detach omitted note drafts so reopening a saved note retrieves its last safe version.
export function tabForPersistence(tab: WorkspaceTab): WorkspaceTab {
  if (tab.kind !== 'note' || !containsKnownSecretMaterial([tab.title, tab.editorContent])) return tab;
  const copy = { ...tab };
  if (containsKnownSecretMaterial(tab.title)) copy.title = '[redacted]';
  if (containsKnownSecretMaterial(tab.editorContent)) {
    delete copy.editorContent;
    delete copy.savedItemId;
  }
  return copy;
}

export type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
export type Subscribe = <T>(channel: string, cb: (payload: T) => void) => () => void;

/** The renderer API over whatever carries requests and events (Electron or Tauri). */
export function createDesktopApi(invoke: Invoke, subscribe: Subscribe): MongoGDesktopApi {
  return {
    system: {
      info: () => invoke(IpcChannels.systemInfo),
    },
    updates: {
      check: () => invoke(IpcChannels.updatesCheck),
      install: () => invoke(IpcChannels.updatesInstall),
      dismiss: () => invoke(IpcChannels.updatesDismiss),
    },
    events: {
      onEngineEvent: (cb) => subscribe(IpcEvents.engine, cb),
      onConnectionState: (cb) => subscribe(IpcEvents.connectionState, cb),
      onAuditChanged: (cb) => subscribe(IpcEvents.auditChanged, cb),
      onExportProgress: (cb) => subscribe(IpcEvents.exportProgress, cb),
      onDataJobProgress: (cb) => subscribe(IpcEvents.dataJobProgress, cb),
      onDatabaseRenameProgress: (cb) => subscribe(IpcEvents.databaseRenameProgress, cb),
      onUpdateStatus: (cb) => subscribe(IpcEvents.updateStatus, cb),
    },
    connections: {
      listGroups: () => invoke(IpcChannels.connListGroups),
      createGroup: (name) => invoke(IpcChannels.connCreateGroup, { name }),
      updateGroup: (group) => invoke(IpcChannels.connUpdateGroup, group),
      deleteGroup: (id) => invoke(IpcChannels.connDeleteGroup, { id }),
      listProfiles: () => invoke(IpcChannels.connListProfiles),
      getProfile: (id) => invoke(IpcChannels.connGetProfile, { profileId: id }),
      createProfile: (input) => invoke(IpcChannels.connCreateProfile, input),
      updateProfile: (id, input) => invoke(IpcChannels.connUpdateProfile, { id, ...input }),
      deleteProfile: (id) => invoke(IpcChannels.connDeleteProfile, { id }),
      connect: (profileId) => invoke(IpcChannels.connConnect, { profileId }),
      disconnect: (profileId) => invoke(IpcChannels.connDisconnect, { profileId }),
      getState: (profileId) => invoke(IpcChannels.connGetState, { profileId }),
      listConnected: () => invoke(IpcChannels.connListConnected),
      testConnection: (uri, options) => invoke(IpcChannels.connTest, { uri, options }),
      testDraft: (input) => invoke(IpcChannels.connTestDraft, input),
      saveAndConnect: (input) => invoke(IpcChannels.connSaveAndConnect, input),
    },
    query: {
      execute: (req) => invoke(IpcChannels.connExecute, req),
      executeSql: (req) => invoke(IpcChannels.connExecuteSql, req),
      cursorFetchNext: (connectionId, cursorId, pageSize, operationId) =>
        invoke(IpcChannels.connCursorFetchNext, { connectionId, cursorId, pageSize, operationId }),
      cursorFetchPrev: (connectionId, cursorId, operationId) =>
        invoke(IpcChannels.connCursorFetchPrev, { connectionId, cursorId, operationId }),
      cursorFetchFull: (connectionId, cursorId, fullValueId) =>
        invoke(IpcChannels.connCursorFetchFull, { connectionId, cursorId, fullValueId }),
      cursorClose: (connectionId, cursorId) =>
        invoke(IpcChannels.connCursorClose, { connectionId, cursorId }),
      cancelFetch: (connectionId, operationId) =>
        invoke(IpcChannels.connFetchCancel, { connectionId, operationId }),
      closeOwner: (connectionId, tabId) =>
        invoke(IpcChannels.connOwnerClose, { connectionId, tabId }),
      cancel: (connectionId, executionId) =>
        invoke(IpcChannels.connExecutionCancel, { connectionId, executionId }),
      listDatabases: (connectionId) =>
        invoke(IpcChannels.connListDatabases, { connectionId }),
      listCollections: (connectionId, database) =>
        invoke(IpcChannels.connListCollections, { connectionId, database }),
      collectionFind: (input) => invoke(IpcChannels.connCollectionFind, input),
      collectionCount: (input) => invoke(IpcChannels.connCollectionCount, input),
      collectionPaste: (input) => invoke(IpcChannels.connCollectionPaste, input),
      collectionInsert: (input) => invoke(IpcChannels.connCollectionInsert, input),
      collectionReplace: (input) => invoke(IpcChannels.connCollectionReplace, input),
      collectionBulkUpdate: (input) => invoke(IpcChannels.connCollectionBulkUpdate, input),
      collectionBulkDelete: (input) => invoke(IpcChannels.connCollectionBulkDelete, input),
      collectionDelete: (input) => invoke(IpcChannels.connCollectionDelete, input),
      collectionRename: (input) => invoke(IpcChannels.connCollectionRename, input),
      collectionDrop: (connectionId, database, collection) =>
        invoke(IpcChannels.connCollectionDrop, { connectionId, database, collection }),
      createDatabase: (input) => invoke(IpcChannels.connDatabaseCreate, input),
      startDatabaseRename: (input) => invoke(IpcChannels.connDatabaseRenameStart, input),
      databaseDrop: (connectionId, database) =>
        invoke(IpcChannels.connDatabaseDrop, { connectionId, database }),
      sampleSchema: (connectionId, database, collection, sampleSize) =>
        invoke(IpcChannels.connSampleSchema, { connectionId, database, collection, sampleSize }),
    },
    admin: {
      createCollection: (input) => invoke(IpcChannels.connCollectionCreate, input),
      emptyCollection: (input) => invoke(IpcChannels.connCollectionEmpty, input),
      emptyDatabase: (input) => invoke(IpcChannels.connDatabaseEmpty, input),
      duplicateCollection: (input) => invoke(IpcChannels.connCollectionDuplicate, input),
      collectionProperties: (input) => invoke(IpcChannels.connCollectionProperties, input),
      databaseStats: (input) => invoke(IpcChannels.connDatabaseStats, input),
      setValidation: (input) => invoke(IpcChannels.connCollectionValidation, input),
      updateView: (input) => invoke(IpcChannels.connViewUpdate, input),
      setIndexHidden: (input) => invoke(IpcChannels.connIndexHidden, input),
      listIndexes: (connectionId, database, collection) =>
        invoke(IpcChannels.connIndexList, { connectionId, database, collection }),
      createIndex: (input) => invoke(IpcChannels.connIndexCreate, input),
      dropIndex: (connectionId, database, collection, name) =>
        invoke(IpcChannels.connIndexDrop, { connectionId, database, collection, name }),
      explain: (input) => invoke(IpcChannels.connExplain, input),
      globalSearch: (input) => invoke(IpcChannels.connGlobalSearch, input),
      startChangeStream: (input) => invoke(IpcChannels.connChangeStart, input),
      pollChangeStream: (connectionId, streamId, maxEvents) =>
        invoke(IpcChannels.connChangePoll, { connectionId, streamId, maxEvents }),
      closeChangeStream: (connectionId, streamId) =>
        invoke(IpcChannels.connChangeClose, { connectionId, streamId }),
      listGridFsFiles: (connectionId, database, bucketName, limit) =>
        invoke(IpcChannels.connGridFsList, { connectionId, database, bucketName, limit }),
      uploadGridFsFile: (input) => invoke(IpcChannels.connGridFsUpload, input),
      downloadGridFsFile: (input) => invoke(IpcChannels.connGridFsDownload, input),
      deleteGridFsFile: (connectionId, database, bucketName, idEjson) =>
        invoke(IpcChannels.connGridFsDelete, { connectionId, database, bucketName, idEjson }),
    },
    workspace: {
      save: (state) => invoke(IpcChannels.workspaceSave, { state: { ...state, tabs: state.tabs.map(tabForPersistence) } }),
      load: () => invoke(IpcChannels.workspaceLoad),
    },
    settings: {
      save: (settings) => invoke(IpcChannels.settingsSave, { settings }),
      load: () => invoke(IpcChannels.settingsLoad),
    },
    saved: {
      list: () => invoke(IpcChannels.savedList),
      createFolder: (input) => invoke(IpcChannels.savedCreateFolder, input),
      updateFolder: (input) => invoke(IpcChannels.savedUpdateFolder, input),
      deleteFolder: (id) => invoke(IpcChannels.savedDeleteFolder, { id }),
      createItem: (input) => invoke(IpcChannels.savedCreateItem, input),
      updateItem: (input) => invoke(IpcChannels.savedUpdateItem, input),
      deleteItem: (id) => invoke(IpcChannels.savedDeleteItem, { id }),
    },
    audit: {
      list: (filter = {}, page = {}) => invoke(IpcChannels.auditList, {
        filter,
        limit: page.limit ?? 100,
        offset: page.offset ?? 0,
      }),
      summary: (filter = {}, bucket = 'day') => invoke(IpcChannels.auditSummary, { filter, bucket }),
      deleteEntry: (id) => invoke(IpcChannels.auditDelete, { id }),
      clear: (input) => invoke(IpcChannels.auditClear, input),
    },
    exports: {
      startCollection: (input) => invoke(IpcChannels.exportCollection, input),
      startQueryResult: (input) => invoke(IpcChannels.exportQueryResult, input),
      cancel: (connectionId, jobId) => invoke(IpcChannels.exportCancel, { connectionId, jobId }),
    },
    dataTransfer: {
      selectFiles: (targetConnectionId) =>
        invoke(IpcChannels.dataTransferSelectFiles, { targetConnectionId }),
      previewFile: (input) => invoke(IpcChannels.dataTransferPreviewFile, input),
      previewCollection: (input) => invoke(IpcChannels.dataTransferPreviewCollection, input),
      countCollection: (input) => invoke(IpcChannels.dataTransferCountCollection, input),
      startFileImport: (input) => invoke(IpcChannels.dataTransferStartFileImport, input),
      startConnectionCopy: (input) => invoke(IpcChannels.dataTransferStartConnectionCopy, input),
      cancel: (jobId) => invoke(IpcChannels.dataTransferCancel, { jobId }),
      saveErrorReport: (jobId) => invoke(IpcChannels.dataTransferSaveErrorReport, { jobId }),
    },
  };
}
