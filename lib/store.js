'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Dual-Mode Persistence Store for Playtested
 *
 * - When DATABASE_URL is set (Google Cloud Run + Neon PostgreSQL):
 *   Stores games, reviews, kv state, and user sessions permanently in PostgreSQL
 *   so containers can scale to zero / redeploy without losing reviews or logins.
 *   Automatically seeds all deduplicated games from db.json on first empty boot.
 *
 * - When DATABASE_URL is NOT set (local development / single VPS):
 *   Uses atomic local db.json + in-memory sessions with zero external dependencies.
 */

class PlaytestedStore {
  constructor({ dbFile, databaseUrl }) {
    this.dbFile = dbFile;
    this.databaseUrl = databaseUrl || '';
    this.isPostgres = Boolean(this.databaseUrl);
    this.pool = null;
    this.baseGameIds = new Set();
    this.memSessions = new Map();
    this._saveTimer = null;
  }

  _rowToGame(r) {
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

  _loadBaseCatalogFromDisk(db) {
    this.baseGameIds.clear();
    if (!fs.existsSync(this.dbFile)) {
      db.games = db.games || [];
      return;
    }
    const parsed = JSON.parse(fs.readFileSync(this.dbFile, 'utf8'));
    const today = new Date().toISOString().slice(0, 10);
    const rawGames = Array.isArray(parsed.games) ? parsed.games : [];
    db.games = rawGames.filter((g) => g && g.id && (!g.date || g.date <= today));
    for (const g of db.games) {
      this.baseGameIds.add(String(g.id));
    }
    if (!this.isPostgres) {
      db.reviews = parsed.reviews || [];
      db.bad = parsed.bad || {};
      db.genOffsets = parsed.genOffsets || {};
      db.marketing = parsed.marketing || {};
      db.indexState = parsed.indexState || null;
      db.hltbCache = parsed.hltbCache || {};
    } else {
      db.genOffsets = parsed.genOffsets || {};
    }
  }

  async init(db) {
    this._loadBaseCatalogFromDisk(db);
    if (!this.isPostgres) {
      return { mode: 'json', games: db.games.length, reviews: db.reviews.length };
    }

    const { Pool } = require('pg');
    this.pool = new Pool({
      connectionString: this.databaseUrl,
      ssl: this.databaseUrl.includes('localhost') ? false : { rejectUnauthorized: false },
      max: 4,
      idleTimeoutMillis: 10000,
    });

    // Only keep lightweight dynamic tables in PostgreSQL (base ~10k catalog loads from db.json
    // on the container filesystem with 0 bytes of DB egress).
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS custom_games (
        id TEXT PRIMARY KEY,
        canonical_key TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        date TEXT NOT NULL DEFAULT '',
        platforms JSONB NOT NULL DEFAULT '["pc"]'::jsonb,
        generations JSONB NOT NULL DEFAULT '[]'::jsonb,
        platform_ids JSONB NOT NULL DEFAULT '{}'::jsonb,
        developer TEXT NOT NULL DEFAULT '',
        publisher TEXT NOT NULL DEFAULT '',
        cover TEXT NOT NULL DEFAULT '',
        hdr TEXT NOT NULL DEFAULT '',
        trend INTEGER NOT NULL DEFAULT 0,
        checked BIGINT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        game_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL,
        steamid TEXT,
        name TEXT NOT NULL,
        avatar TEXT NOT NULL DEFAULT '',
        score INTEGER NOT NULL,
        breakdown JSONB,
        text TEXT NOT NULL DEFAULT '',
        hours REAL NOT NULL DEFAULT 0,
        legacy BOOLEAN NOT NULL DEFAULT FALSE,
        legacy_era TEXT NOT NULL DEFAULT '',
        ts BIGINT NOT NULL,
        edited BOOLEAN NOT NULL DEFAULT FALSE
      );

      ALTER TABLE reviews ADD COLUMN IF NOT EXISTS breakdown JSONB;

      CREATE UNIQUE INDEX IF NOT EXISTS reviews_unique_user_platform
        ON reviews (game_id, platform, account_id);

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        sid TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at BIGINT NOT NULL
      );
    `);

    const [customGamesRes, reviewsRes, kvRes] = await Promise.all([
      this.pool.query('SELECT * FROM custom_games'),
      this.pool.query('SELECT * FROM reviews ORDER BY ts DESC'),
      this.pool.query('SELECT key, value FROM kv_state'),
    ]);

    const gameById = new Map(db.games.map((g) => [String(g.id), g]));
    for (const row of customGamesRes.rows) {
      const g = this._rowToGame(row);
      if (gameById.has(g.id)) {
        Object.assign(gameById.get(g.id), g);
      } else {
        db.games.push(g);
        gameById.set(g.id, g);
      }
    }

    db.reviews = reviewsRes.rows.map((r) => ({
      gameId: String(r.game_id),
      platform: r.platform,
      accountId: String(r.account_id),
      ...(r.steamid ? { steamid: String(r.steamid) } : {}),
      name: r.name,
      avatar: r.avatar || '',
      score: Number(r.score),
      ...(r.breakdown && typeof r.breakdown === 'object' ? { breakdown: r.breakdown } : {}),
      text: r.text || '',
      hours: Number(r.hours) || 0,
      ...(r.legacy ? { legacy: true, legacyEra: r.legacy_era || '' } : {}),
      ts: Number(r.ts) || Date.now(),
      edited: Boolean(r.edited),
    }));

    // Backwards-compat migration safety net: if an existing review references a game that was
    // stored only in the legacy `games` table (not in db.json or custom_games), fetch ONLY those
    // specific reviewed IDs and copy them into custom_games.
    const missingReviewedIds = [...new Set(db.reviews.map((r) => String(r.gameId)).filter((id) => !gameById.has(id)))];
    if (missingReviewedIds.length) {
      try {
        const legacyRes = await this.pool.query('SELECT * FROM games WHERE id = ANY($1::text[])', [missingReviewedIds]);
        if (legacyRes.rows.length) {
          const recovered = legacyRes.rows.map((r) => this._rowToGame(r));
          for (const g of recovered) {
            db.games.push(g);
            gameById.set(g.id, g);
          }
          await this.upsertGamesBatch(recovered, { force: true }).catch(() => {});
          console.log(`[store] Migrated ${recovered.length} reviewed custom game(s) from legacy games table.`);
        }
      } catch {
        // Legacy `games` table may not exist on fresh databases — safe to ignore.
      }
    }

    const kvMap = Object.fromEntries(kvRes.rows.map((r) => [r.key, r.value]));
    db.bad = kvMap.bad || {};
    db.genOffsets = kvMap.genOffsets || db.genOffsets || {};
    db.marketing = kvMap.marketing || {};
    db.indexState = kvMap.indexState || null;
    db.hltbCache = kvMap.hltbCache || {};

    return {
      mode: 'postgres-delta',
      games: db.games.length,
      customGames: customGamesRes.rows.length,
      reviews: db.reviews.length,
    };
  }

  saveLocalSync(db) {
    if (this.isPostgres) return;
    const tmp = this.dbFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, this.dbFile);
  }

  async upsertGame(g, opts = {}) {
    if (!this.isPostgres || !this.pool || !g || !g.id) return;
    await this.upsertGamesBatch([g], opts);
  }

  async upsertGamesBatch(games, { force = false } = {}) {
    if (!this.isPostgres || !this.pool || !games.length) return;
    // Only persist games not already bundled in db.json (unless force=true) to keep Postgres tiny.
    const targets = force
      ? games.filter((g) => g && g.id)
      : games.filter((g) => g && g.id && !this.baseGameIds.has(String(g.id)));
    if (!targets.length) return;

    const CHUNK = 200;
    for (let i = 0; i < targets.length; i += CHUNK) {
      const slice = targets.slice(i, i + CHUNK);
      const values = [];
      const placeholders = slice.map((g, idx) => {
        const base = idx * 13;
        values.push(
          String(g.id),
          String(g.canonicalKey || ''),
          String(g.name || ''),
          String(g.date || ''),
          JSON.stringify(g.platforms || ['pc']),
          JSON.stringify(g.generations || []),
          JSON.stringify(g.platformIds || {}),
          String(g.developer || ''),
          String(g.publisher || ''),
          String(g.cover || ''),
          String(g.hdr || ''),
          Number(g.trend) || 0,
          Number(g.checked) || Date.now()
        );
        return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5}::jsonb,$${base + 6}::jsonb,$${base + 7}::jsonb,$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13})`;
      });

      await this.pool.query(
        `INSERT INTO custom_games (id, canonical_key, name, date, platforms, generations, platform_ids, developer, publisher, cover, hdr, trend, checked)
         VALUES ${placeholders.join(',')}
         ON CONFLICT (id) DO UPDATE SET
           canonical_key = EXCLUDED.canonical_key,
           name = EXCLUDED.name,
           date = EXCLUDED.date,
           platforms = EXCLUDED.platforms,
           generations = EXCLUDED.generations,
           platform_ids = EXCLUDED.platform_ids,
           developer = EXCLUDED.developer,
           publisher = EXCLUDED.publisher,
           cover = EXCLUDED.cover,
           hdr = EXCLUDED.hdr,
           trend = EXCLUDED.trend,
           checked = EXCLUDED.checked`,
        values
      );
    }
  }

  async upsertReview(r) {
    if (!this.isPostgres || !this.pool) return;
    const ownerId = String(r.accountId || r.steamid || '');
    const id = `${r.gameId}:${r.platform}:${ownerId}`;
    await this.pool.query(
      `INSERT INTO reviews (id, game_id, platform, account_id, steamid, name, avatar, score, breakdown, text, hours, legacy, legacy_era, ts, edited)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (game_id, platform, account_id) DO UPDATE SET
         name = EXCLUDED.name,
         avatar = EXCLUDED.avatar,
         score = EXCLUDED.score,
         breakdown = EXCLUDED.breakdown,
         text = EXCLUDED.text,
         hours = EXCLUDED.hours,
         legacy = EXCLUDED.legacy,
         legacy_era = EXCLUDED.legacy_era,
         ts = EXCLUDED.ts,
         edited = EXCLUDED.edited`,
      [
        id,
        String(r.gameId),
        r.platform,
        ownerId,
        r.steamid || null,
        String(r.name || ''),
        String(r.avatar || ''),
        Number(r.score),
        r.breakdown ? JSON.stringify(r.breakdown) : null,
        String(r.text || ''),
        Number(r.hours) || 0,
        Boolean(r.legacy),
        String(r.legacyEra || ''),
        Number(r.ts) || Date.now(),
        Boolean(r.edited),
      ]
    );
  }

  async deleteGame(id) {
    if (!this.isPostgres || !this.pool) return;
    await this.pool.query('DELETE FROM custom_games WHERE id = $1', [String(id)]);
  }

  async migrateReviewsGameId(oldGameId, newGameId) {
    if (!this.isPostgres || !this.pool) return;
    const oldId = String(oldGameId);
    const newId = String(newGameId);
    if (!oldId || !newId || oldId === newId) return;
    const existing = await this.pool.query('SELECT * FROM reviews WHERE game_id = $1', [oldId]);
    for (const row of existing.rows) {
      const nextPk = `${newId}:${row.platform}:${row.account_id}`;
      await this.pool.query(
        `INSERT INTO reviews (id, game_id, platform, account_id, steamid, name, avatar, score, breakdown, text, hours, legacy, legacy_era, ts, edited)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (game_id, platform, account_id) DO NOTHING`,
        [
          nextPk,
          newId,
          row.platform,
          row.account_id,
          row.steamid,
          row.name,
          row.avatar,
          row.score,
          row.breakdown ? JSON.stringify(row.breakdown) : null,
          row.text,
          row.hours,
          row.legacy,
          row.legacy_era,
          row.ts,
          row.edited,
        ]
      );
      await this.pool.query('DELETE FROM reviews WHERE id = $1', [row.id]);
    }
  }

  async deleteReview(gameId, platform, ownerId) {
    if (!this.isPostgres || !this.pool) return;
    await this.pool.query(
      'DELETE FROM reviews WHERE game_id = $1 AND platform = $2 AND account_id = $3',
      [String(gameId), String(platform), String(ownerId)]
    );
  }

  async setKv(key, value) {
    if (!this.isPostgres || !this.pool) return;
    await this.pool.query(
      `INSERT INTO kv_state (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, JSON.stringify(value)]
    );
  }

  // ---- Persistent Sessions (survives Render/Cloud Run restarts & keeps session library cached) ----
  async getSession(sid) {
    if (!sid) return null;
    if (this.memSessions.has(sid)) return this.memSessions.get(sid);
    if (!this.isPostgres || !this.pool) return null;
    try {
      const res = await this.pool.query('SELECT data FROM sessions WHERE sid = $1', [sid]);
      if (!res.rows.length) return null;
      const session = res.rows[0].data;
      if (session && session.accounts) {
        const SESSION_LIB_TTL_MS = 6 * 60 * 60 * 1000;
        for (const p of ['pc', 'ps', 'xbox']) {
          const acc = session.accounts[p];
          if (!acc) continue;
          const lib = acc.lib;
          if (!lib || !Array.isArray(lib.d) || !Number.isFinite(lib.t) || Date.now() - lib.t >= SESSION_LIB_TTL_MS) {
            acc.lib = null;
          }
        }
      }
      this.memSessions.set(sid, session);
      return session;
    } catch {
      return null;
    }
  }

  async saveSession(sid, session) {
    if (!sid || !session) return;
    if (this.memSessions.size >= 5000 && !this.memSessions.has(sid)) {
      const oldestKey = this.memSessions.keys().next().value;
      if (oldestKey) this.memSessions.delete(oldestKey);
    }
    this.memSessions.set(sid, session);
    if (!this.isPostgres || !this.pool) return;
    // Strip short-lived OAuth/PSN tokens AND bulky library snapshots when persisting to Postgres
    // (libraries stay cached in server RAM + browser sessionStorage, keeping session rows ~300 bytes).
    const cleanAccounts = {};
    for (const p of ['pc', 'ps', 'xbox']) {
      const a = session.accounts?.[p];
      if (!a) {
        cleanAccounts[p] = null;
      } else {
        const { lib, accessToken, xstsToken, uhs, ...safe } = a;
        cleanAccounts[p] = safe;
      }
    }
    const payload = {
      accounts: cleanAccounts,
      psnChallenge: session.psnChallenge || null,
      xboxChallenge: session.xboxChallenge || null,
    };
    try {
      await this.pool.query(
        `INSERT INTO sessions (sid, data, updated_at) VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (sid) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
        [sid, JSON.stringify(payload), Date.now()]
      );
    } catch (err) {
      console.warn('[store] Session persist failed:', err.message);
    }
  }

  async deleteSession(sid) {
    if (!sid) return;
    this.memSessions.delete(sid);
    if (!this.isPostgres || !this.pool) return;
    await this.pool.query('DELETE FROM sessions WHERE sid = $1', [sid]).catch(() => {});
  }

  async close() {
    if (this.pool) await this.pool.end().catch(() => {});
  }
}

module.exports = { PlaytestedStore };
