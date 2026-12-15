import {existsSync, mkdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import refill from './wechat/cloudfunctions/poker/course-refill.js';

const require = createRequire(import.meta.url);
export const courseBankDir = () => process.env.POKER_COURSE_BANK_DIR || join(homedir(), '.poker-trainer', 'course-bank');

// SQLite provides cross-process reservation and crash rollback. No file or
// database connection is created just by launching the desktop server.
export function createDesktopRefill({dir, bank, model, clock, caps}) {
  const path = join(dir, 'refill.sqlite');
  function mutate(fn, {create = false} = {}) {
    if (!existsSync(path)) {
      if (!create) return; // Idle timers never create files.
      mkdirSync(dir, {recursive:true, mode:0o700});
    }
    const {DatabaseSync} = require('node:sqlite'); // available in the bundled Electron
    const db = new DatabaseSync(path);
    try {
      // Fail fast on contention: losing a low-stock hint is preferable to
      // blocking an interactive request or issuing an unaccounted model call.
      db.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS refill (id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
      const row = db.prepare('SELECT state FROM refill WHERE id=1').get();
      const update = fn(row && JSON.parse(row.state));
      if (update) db.prepare('INSERT OR REPLACE INTO refill (id,state) VALUES (1,?)').run(JSON.stringify(update.state));
      db.exec('COMMIT');
      return update?.value;
    } finally { db.close(); }
  }
  return refill.createRefill({mutate, bank, clock, caps, infer:prompt => model(null, prompt)});
}
