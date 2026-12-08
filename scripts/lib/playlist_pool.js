'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteFileSync } = require('./http_range');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const POOLS_FILE = path.join(PROJECT_ROOT, 'config', 'playlist_pools.json');

const VALID_POOLS = ['morning', 'night'];

function normalizePoolName(scene) {
  if (!scene) return null;
  const s = String(scene).trim().toLowerCase();
  if (s === 'morning' || s === 'sport' || s === 'game' || s === 'play') return 'morning';
  if (s === 'night' || s === 'evening' || s === 'sleep' || s === 'focus') return 'night';
  return null;
}

/**
 * Determine the active pool name based on China Standard Time (Asia/Shanghai),
 * independent of the host OS timezone (e.g. UTC on Linux servers).
 * 05:00..17:59 -> 'morning', 18:00..04:59 -> 'night'.
 */
function getActivePoolNameForTime(date = new Date()) {
  const hourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    hour12: false,
  }).format(date);
  const hour = parseInt(hourStr, 10) % 24;
  return (hour >= 5 && hour < 18) ? 'morning' : 'night';
}

function loadPools() {
  const out = {
    pools: { morning: [], night: [] },
    fetch_updates_pool: true,
    updated_at: null,
  };
  try {
    if (fs.existsSync(POOLS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(POOLS_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (raw.pools && typeof raw.pools === 'object') {
          for (const k of VALID_POOLS) {
            if (Array.isArray(raw.pools[k])) {
              out.pools[k] = [...new Set(raw.pools[k].filter(x => typeof x === 'string' && x.trim()))];
            }
          }
        }
        if (typeof raw.fetch_updates_pool === 'boolean') {
          out.fetch_updates_pool = raw.fetch_updates_pool;
        }
        out.updated_at = raw.updated_at || null;
      }
    }
  } catch (e) {
    console.error('[pool] loadPools error:', e.message);
  }
  return out;
}

function savePools(cfg) {
  const srcPools = cfg.pools || {};
  const next = {
    pools: {
      morning: [...new Set((srcPools.morning || []).filter(x => typeof x === 'string' && x.trim()))],
      night: [...new Set((srcPools.night || []).filter(x => typeof x === 'string' && x.trim()))],
    },
    fetch_updates_pool: cfg.fetch_updates_pool !== false,
    updated_at: new Date().toISOString(),
  };
  atomicWriteFileSync(POOLS_FILE, JSON.stringify(next, null, 2));
  return next;
}

/**
 * Add or remove a playlist key from 'morning' or 'night' pool.
 * Strict pool-only invariant: a playlist cannot be left in zero pools;
 * callers must either assign it to the other pool or delete it permanently.
 */
function setPoolMembership(key, poolName, enabled) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new Error('invalid playlist key');
  }
  const cleanKey = key.trim();
  const target = normalizePoolName(poolName);
  if (!target) throw new Error('pool must be morning or night');

  const cfg = loadPools();
  const other = target === 'night' ? 'morning' : 'night';
  const targetSet = new Set(cfg.pools[target] || []);

  if (enabled) {
    targetSet.add(cleanKey);
  } else {
    if (!(cfg.pools[other] || []).includes(cleanKey)) {
      throw new Error('歌单必须属于早安池或晚安池；若不需要请直接删除歌单');
    }
    targetSet.delete(cleanKey);
  }
  cfg.pools[target] = [...targetSet];
  return savePools(cfg);
}

/**
 * Move a playlist exclusively to the target pool ('morning' or 'night').
 */
function movePlaylistToPool(key, poolName) {
  if (typeof key !== 'string' || !key.trim()) throw new Error('invalid playlist key');
  const cleanKey = key.trim();
  const target = normalizePoolName(poolName);
  if (!target) throw new Error('pool must be morning or night');
  const other = target === 'night' ? 'morning' : 'night';
  const cfg = loadPools();
  cfg.pools[other] = (cfg.pools[other] || []).filter(x => x !== cleanKey);
  if (!(cfg.pools[target] || []).includes(cleanKey)) {
    cfg.pools[target].unshift(cleanKey);
  }
  return savePools(cfg);
}

/**
 * Remove a playlist key from all pools (used when permanently deleting a playlist).
 */
function removePlaylistFromAllPools(key) {
  if (typeof key !== 'string' || !key.trim()) return loadPools();
  const cleanKey = key.trim();
  const cfg = loadPools();
  cfg.pools.morning = (cfg.pools.morning || []).filter(x => x !== cleanKey);
  cfg.pools.night = (cfg.pools.night || []).filter(x => x !== cleanKey);
  return savePools(cfg);
}

/**
 * DJ fetch always inserts directly into the corresponding pool ('morning' or 'night').
 * There is no non-pool state.
 */
function addFetchedPlaylistToPool(scene, playlistName) {
  if (!playlistName || typeof playlistName !== 'string') return { added: false, pool: null };
  const cleanName = playlistName.trim();
  if (!cleanName) return { added: false, pool: null };
  const pool = normalizePoolName(scene) || getActivePoolNameForTime();
  const cfg = loadPools();
  const existed = (cfg.pools[pool] || []).includes(cleanName);
  if (!existed) {
    cfg.pools[pool].unshift(cleanName);
    savePools(cfg);
  }
  return { added: !existed, pool, cfg };
}

/**
 * Strict pool-only candidate resolver:
 *   1. Returns playable playlists configured in `targetPool` (preserving pool order).
 *   2. Never falls back to non-pool / untagged songs. If `targetPool` is completely
 *      empty, falls back only to the other curated pool so playback never dies.
 */
function resolvePoolCandidates(availableGroups, poolName = null) {
  const cfg = loadPools();
  const targetPool = normalizePoolName(poolName) || getActivePoolNameForTime();
  const byKey = new Map();
  for (const g of availableGroups) {
    if (g && g.key && g.songCount > 0) byKey.set(g.key, g);
  }

  const primary = (cfg.pools[targetPool] || []).filter(k => byKey.has(k));
  if (primary.length > 0) {
    return {
      pool: targetPool,
      source: 'pool',
      candidates: primary.map(k => byKey.get(k)),
    };
  }

  const otherPool = targetPool === 'night' ? 'morning' : 'night';
  const secondary = (cfg.pools[otherPool] || []).filter(k => byKey.has(k));
  return {
    pool: otherPool,
    source: secondary.length > 0 ? 'other_pool' : 'empty',
    candidates: secondary.map(k => byKey.get(k)),
  };
}

/**
 * Pick the next playlist candidate after `currentKey` (wrap-around).
 * If `currentKey` is not in candidates, returns candidates[0].
 */
function pickNextCandidate(candidates, currentKey) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (candidates.length === 1) return { item: candidates[0], index: 0, total: 1 };
  const idx = currentKey ? candidates.findIndex(c => c.key === currentKey || c.name === currentKey) : -1;
  const nextIdx = idx >= 0 ? (idx + 1) % candidates.length : 0;
  return { item: candidates[nextIdx], index: nextIdx, total: candidates.length };
}

module.exports = {
  POOLS_FILE,
  VALID_POOLS,
  normalizePoolName,
  getActivePoolNameForTime,
  loadPools,
  savePools,
  setPoolMembership,
  movePlaylistToPool,
  removePlaylistFromAllPools,
  addFetchedPlaylistToPool,
  resolvePoolCandidates,
  pickNextCandidate,
};
