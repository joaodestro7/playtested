'use strict';

/**
 * One-time utility to export all games stored in Neon's legacy `games` table
 * (plus `custom_games`) into local `db.json` so all 20k+ indexed titles live
 * in the repo and load from Render's container disk with 0 bytes of Neon egress.
 *
 * Usage (once Neon quota resets):
 *   DATABASE_URL="postgres://..." node scripts/export-neon-catalog.js
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { deduplicateCatalog } = require('../lib/dedupe');

const DB_FILE = path.join(__dirname, '..', 'db.json');

function rowToGame(r) {
  return {
    id: String(r.id),
    canonicalKey: r.canonical_key || '',
    name: r.name,
    date: r.date || '',
    platforms: Array.isArray(r.platforms) ? r.platforms : ['pc'],
    ...(Array.isArray(r.generations) && r.generations.length ? { generations: r.generations } : {}),
    platformIds: r.platform_ids || {},
    developer: r.developer || '',
    publisher: r.publisher || '',
    cover: r.cover || '',
    hdr: r.hdr || '',
    trend: Number(r.trend) || 0,
    checked: Number(r.checked) || 0,
  };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL || '';
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL environment variable.');
    process.exit(1);
  }

  const base = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : {};
  const byId = new Map((base.games || []).map((g) => [String(g.id), g]));
  const beforeCount = byId.size;

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes('localhost') ? false : { rejectUnauthorized: false },
    max: 2,
  });

  try {
    for (const table of ['games', 'custom_games']) {
      try {
        const res = await pool.query(`SELECT * FROM ${table}`);
        for (const row of res.rows) {
          const g = rowToGame(row);
          if (g.id && g.name) byId.set(g.id, g);
        }
        console.log(`Read ${res.rows.length} row(s) from ${table}.`);
      } catch (err) {
        console.warn(`Skipping ${table}: ${err.message}`);
      }
    }

    const db = {
      ...base,
      games: [...byId.values()],
      reviews: base.reviews || [],
    };
    deduplicateCatalog(db);

    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
    console.log(`Updated db.json: ${beforeCount} -> ${db.games.length} deduplicated games.`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Export failed:', err.message);
  process.exit(1);
});
