/**
 * Saves a secret like the Electron versions of MongoG did, for the Rust test
 * `reads_what_electron_wrote_here`. Run with Electron; MONGOG_ELECTRON_DATA is
 * the data folder to use.
 */
const { writeFileSync } = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');

const directory = process.env.MONGOG_ELECTRON_DATA;
app.setName('MongoG');
app.setPath('userData', directory);
app.whenReady().then(async () => {
  const sealed = await safeStorage.encryptStringAsync('{"password":"pâss wörd 123"}');
  writeFileSync(path.join(directory, 'secret.txt'), sealed.toString('base64'));
  // Quitting, unlike exiting, writes the key of Windows to "Local State".
  app.quit();
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
