import { expect, it } from 'vitest';
import * as ipc from '../../../src/shared/ipc/index.js';

const ns = { connectionId: 'c', database: 'db', collection: 'items' };

it('requires an unambiguous create form, explicit copy mode and typed collMod fields', () => {
  expect(ipc.connCollectionCreateSchema.safeParse(ns).success).toBe(true);
  const view = { ...ns, viewOn: 'source', pipelineEjson: '[]' };
  expect(ipc.connCollectionCreateSchema.safeParse(view).success).toBe(true);
  expect(ipc.connCollectionCreateSchema.safeParse({ ...view, optionsEjson: '{}' }).success).toBe(false);
  expect(ipc.connViewUpdateSchema.safeParse({ ...ns, pipelineEjson: '[]' }).success).toBe(false);
  expect(ipc.connCollectionDuplicateSchema.safeParse({ ...ns, newName: 'copy' }).success).toBe(false);
  expect(ipc.connCollectionValidationSchema.safeParse({
    ...ns, validatorEjson: '{}', validationLevel: 'moderate', validationAction: 'allow',
  }).success).toBe(false);
  expect(ipc.connIndexHiddenSchema.safeParse({ ...ns, name: 'a_1', hidden: 1 }).success).toBe(false);
  expect(ipc.connDatabaseEmptySchema.safeParse(ns).success).toBe(false);
});
