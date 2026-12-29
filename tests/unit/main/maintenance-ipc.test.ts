import { beforeAll, expect, it, vi } from 'vitest';
import { registerIpcHandlers, type HandlerContext } from '../../../src/main/ipc/handlers.js';
import { IpcChannels } from '../../../src/shared/ipc/index.js';
import { appError } from '../../../src/shared/errors/index.js';

const handlers = vi.hoisted(() => new Map<string, (event: object, payload: object) => Promise<unknown>>());
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: (event: object, payload: object) => Promise<unknown>) => handlers.set(name, handler) },
  app: {}, dialog: {}, utilityProcess: {},
}));

const db = { connectionId: 'c', database: 'db' };
const ns = { ...db, collection: 'items' };
const writes: Array<[string, object]> = [
  [IpcChannels.connCollectionEmpty, ns],
  [IpcChannels.connDatabaseEmpty, db],
  [IpcChannels.connCollectionDuplicate, { ...ns, newName: 'copy', copyDocuments: false }],
  [IpcChannels.connCollectionCreate, ns],
  [IpcChannels.connCollectionCreate, { ...ns, viewOn: 'raw', pipelineEjson: '[]' }],
  [IpcChannels.connCollectionValidation, { ...ns, validatorEjson: '', validationLevel: 'off', validationAction: 'warn' }],
  [IpcChannels.connViewUpdate, { ...ns, viewOn: 'raw', pipelineEjson: '[]' }],
  [IpcChannels.connCollectionPaste, { ...ns, documentsEjson: ['{"name":"private"}'], onDuplicateId: 'skip' }],
  [IpcChannels.connIndexHidden, { ...ns, name: 'price_1', hidden: false }],
];
const request = vi.fn().mockResolvedValue({ deletedCount: 1 });
const assertAvailable = vi.fn();
const profile = { name: 'Test', readOnly: true };
const audit = vi.fn((_context: object, run: () => Promise<unknown>) => run());

beforeAll(() => {
  registerIpcHandlers({
    getDb: () => ({ profiles: { byId: () => profile } }),
    supervisor: { get: () => ({ request }) },
    databaseRenames: { assertConnectionAvailable: assertAvailable },
    audit: { run: audit },
  } as unknown as HandlerContext, () => true);
});

it('refuses extra payload keys on every maintenance channel before dispatch', async () => {
  for (const [channel, payload] of [...writes, [IpcChannels.connDatabaseStats, db] as const,
    [IpcChannels.connCollectionProperties, ns] as const]) {
    await expect(handlers.get(channel)!({}, { ...payload, readOnly: false }))
      .resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('Invalid IPC payload') } });
  }
  expect(request).not.toHaveBeenCalled();
});

it('audits and blocks all mutations on read-only connections and during renames', async () => {
  for (const [channel, payload] of writes) {
    profile.readOnly = true;
    await expect(handlers.get(channel)!({}, payload)).resolves.toMatchObject({ error: { category: 'ReadOnlyProtection' } });
    profile.readOnly = false;
    assertAvailable.mockImplementationOnce(() => { throw appError('Validation', 'Renaming'); });
    await expect(handlers.get(channel)!({}, payload)).resolves.toMatchObject({ error: { message: 'Renaming' } });
  }
  expect(JSON.stringify(audit.mock.calls)).not.toContain('private');
  expect(audit).toHaveBeenCalledTimes(2 * writes.length);
  expect(request).not.toHaveBeenCalled();
});

it('tracks each long operation as one pending request without a watchdog', async () => {
  profile.readOnly = false;
  for (const [channel, payload] of writes.slice(0, 3)) {
    await handlers.get(channel)!({}, payload);
    expect(request).toHaveBeenLastCalledWith(expect.any(String), { input: payload }, { timeoutMS: 0 });
  }
  expect(request).toHaveBeenCalledTimes(3);
});
