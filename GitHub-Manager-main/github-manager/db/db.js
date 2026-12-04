// JawsDB MySQL connection (Heroku add-on).
// The add-on sets JAWSDB_URL automatically, e.g.
//   mysql://user:password@host:3306/database
// If JAWSDB_URL is not set (local dev without a database), getPool() returns
// null and the server runs with persistence disabled — the app still works,
// preferences just stay on the device (localStorage) instead of the server.

import mysql from 'mysql2/promise';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let pool = null;

export function getPool() {
  if (pool) return pool;
  const url = process.env.JAWSDB_URL;
  if (!url) return null;
  pool = mysql.createPool({
    uri: url,
    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 0,
  });
  return pool;
}

export async function initDb() {
  const p = getPool();
  if (!p) {
    console.log('JAWSDB_URL not set — running without database persistence.');
    return;
  }
  const schemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schema.sql');
  const schema = fs.readFileSync(schemaPath, 'utf8');
  const statements = schema.split(';').map((s) => s.trim()).filter(Boolean);
  for (const stmt of statements) {
    await p.query(stmt);
  }
  console.log('Database schema ready.');
}
