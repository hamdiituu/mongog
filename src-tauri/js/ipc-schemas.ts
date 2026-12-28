/** The zod schemas of `src/shared/ipc` as JSON Schema, for the checks in `ipc/schema.rs`. */
import { z } from 'zod';
import * as ipc from '../../src/shared/ipc/index.js';

const channels = ipc.IpcChannels;
const empty = z.object({}).strict();

const schemas: Record<keyof typeof channels, z.ZodType> = {
  systemInfo: empty,
  connListGroups: empty,
  connCreateGroup: ipc.createGroupSchema,
  connUpdateGroup: ipc.updateGroupSchema,
  connDeleteGroup: ipc.deleteGroupSchema,
  connListProfiles: empty,
  connGetProfile: ipc.getStateSchema,
  connCreateProfile: ipc.createProfileSchema,
  connUpdateProfile: ipc.updateProfileSchema,
  connDeleteProfile: ipc.deleteProfileSchema,
  connConnect: ipc.connectSchema,
  connDisconnect: ipc.disconnectSchema,
  connGetState: ipc.getStateSchema,
  connListConnected: empty,
  connTest: ipc.testConnectionSchema,
  connTestDraft: ipc.connectionDraftRequestSchema,
  connSaveAndConnect: ipc.connectionDraftRequestSchema,
  connExecute: ipc.connExecuteSchema,
  connExecuteSql: ipc.connExecuteSqlSchema,
  connCursorFetchNext: ipc.connCursorFetchNextSchema,
  connCursorFetchPrev: ipc.connCursorFetchPrevSchema,
  connCursorFetchFull: ipc.connCursorFetchFullSchema,
  connCursorClose: ipc.connCursorCloseSchema,
  connFetchCancel: ipc.connFetchCancelSchema,
  connOwnerClose: ipc.connOwnerCloseSchema,
  connExecutionCancel: ipc.connExecutionCancelSchema,
  connListDatabases: ipc.connListDatabasesSchema,
  connListCollections: ipc.connListCollectionsSchema,
  connCollectionFind: ipc.connCollectionFindSchema,
  connCollectionCount: ipc.connCollectionCountSchema,
  connCollectionInsert: ipc.connCollectionInsertSchema,
  connCollectionReplace: ipc.connCollectionReplaceSchema,
  connCollectionBulkUpdate: ipc.connCollectionBulkUpdateSchema,
  connCollectionBulkDelete: ipc.connCollectionBulkDeleteSchema,
  connCollectionDelete: ipc.connCollectionDeleteSchema,
  connCollectionRename: ipc.connCollectionRenameSchema,
  connCollectionDrop: ipc.connCollectionDropSchema,
  connDatabaseCreate: ipc.connDatabaseCreateSchema,
  connDatabaseRenameStart: ipc.connDatabaseRenameStartSchema,
  connDatabaseDrop: ipc.connDatabaseDropSchema,
  connSampleSchema: ipc.sampleSchemaSchema,
  connIndexList: ipc.connIndexListSchema,
  connIndexCreate: ipc.connIndexCreateSchema,
  connIndexDrop: ipc.connIndexDropSchema,
  connExplain: ipc.connExplainSchema,
  connGlobalSearch: ipc.connGlobalSearchSchema,
  connChangeStart: ipc.connChangeStartSchema,
  connChangePoll: ipc.connChangePollSchema,
  connChangeClose: ipc.connChangeCloseSchema,
  connGridFsList: ipc.connGridFsListSchema,
  connGridFsUpload: ipc.connGridFsUploadSchema,
  connGridFsDownload: ipc.connGridFsDownloadSchema,
  connGridFsDelete: ipc.connGridFsDeleteSchema,
  workspaceSave: ipc.workspaceSaveSchema,
  workspaceLoad: empty,
  settingsSave: ipc.settingsSaveSchema,
  settingsLoad: empty,
  savedList: empty,
  savedCreateFolder: ipc.savedCreateFolderSchema,
  savedUpdateFolder: ipc.savedUpdateFolderSchema,
  savedDeleteFolder: ipc.savedDeleteFolderSchema,
  savedCreateItem: ipc.savedCreateItemSchema,
  savedUpdateItem: ipc.savedUpdateItemSchema,
  savedDeleteItem: ipc.savedDeleteItemSchema,
  auditList: ipc.auditListSchema,
  auditSummary: ipc.auditSummarySchema,
  auditDelete: ipc.auditDeleteSchema,
  auditClear: ipc.auditClearSchema,
  exportCollection: ipc.exportCollectionSchema,
  exportQueryResult: ipc.exportQueryResultSchema,
  exportCancel: ipc.exportCancelSchema,
  dataTransferSelectFiles: ipc.dataTransferSelectFilesSchema,
  dataTransferPreviewFile: ipc.dataTransferPreviewFileSchema,
  dataTransferPreviewCollection: ipc.dataTransferPreviewCollectionSchema,
  dataTransferCountCollection: ipc.dataTransferCountCollectionSchema,
  dataTransferStartFileImport: ipc.dataTransferStartFileImportSchema,
  dataTransferStartConnectionCopy: ipc.dataTransferStartConnectionCopySchema,
  dataTransferCancel: ipc.dataTransferCancelSchema,
  dataTransferSaveErrorReport: ipc.dataTransferSaveErrorReportSchema,
  updatesCheck: ipc.updatesCheckSchema,
  updatesInstall: ipc.updatesInstallSchema,
  updatesDismiss: ipc.updatesDismissSchema,
};

/**
 * JSON Schema has no word for `trim()`; `x-trim` marks it. Custom refinements
 * are missing here and are checked in `ipc/schema.rs`.
 */
export function ipcJsonSchemas(): Record<string, unknown> {
  return Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [
    channels[name as keyof typeof channels],
    z.toJSONSchema(schema, {
      io: 'input',
      override: ({ zodSchema, jsonSchema }) => {
        const { checks = [] } = zodSchema._zod.def as { checks?: z.core.$ZodCheck[] };
        if (checks.some((check) => check._zod.def.check === 'overwrite')) jsonSchema['x-trim'] = true;
      },
    }),
  ]));
}
