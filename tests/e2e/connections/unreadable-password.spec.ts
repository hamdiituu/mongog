import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { MongoClient } from 'mongodb';

import { expect, test } from '../fixtures/mongog-test.js';

test('a saved password that cannot be read is asked for again', async ({ mongog }) => {
  test.setTimeout(120_000);
  const user = `unreadable_${mongog.databaseName}`.slice(0, 60);
  const server = new MongoClient(mongog.mongoUri);
  const users = server.db('admin');
  await users.command({ createUser: user, pwd: 'first secret', roles: ['readAnyDatabase'] });
  try {
    let { page } = await mongog.launch();
    await page.getByRole('button', { name: 'New Connection', exact: true }).click();
    await page.getByLabel('Connection name').fill('Old Password');
    await page.getByLabel('Connection URI').fill(`${mongog.mongoUri}&authSource=admin`);
    await page.getByLabel('Username').fill(user);
    await page.getByLabel('Password').fill('first secret');
    await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
    await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
    await mongog.close();

    const db = new DatabaseSync(join(mongog.userDataPath, 'mongog.db'));
    db.prepare('UPDATE secrets SET blob = ?').run(Buffer.from('mongog:v1:async\0from another computer'));
    db.close();

    ({ page } = await mongog.launch());
    const explorer = page.getByRole('navigation', { name: 'Connection explorer' });
    await explorer.getByRole('button', { name: 'Connect', exact: true }).click();
    const request = page.getByRole('main').getByText('The saved password of this connection could not be read.');
    await expect(request).toBeVisible({ timeout: 15_000 });
    const password = page.getByPlaceholder('Enter the password again');
    await expect(password).toBeFocused();
    await password.fill('first secret');
    await page.getByRole('button', { name: 'Test, Save & Connect' }).click();
    await expect(page.getByText('Connection tested, saved, and connected.')).toBeVisible({ timeout: 30_000 });
    await expect(request).toBeHidden();
  } finally {
    await users.command({ dropUser: user });
    await server.close();
  }
});
