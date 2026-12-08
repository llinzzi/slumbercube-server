#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const {
  POOLS_FILE,
  normalizePoolName,
  getActivePoolNameForTime,
  loadPools,
  setPoolMembership,
  movePlaylistToPool,
  removePlaylistFromAllPools,
  addFetchedPlaylistToPool,
  resolvePoolCandidates,
  pickNextCandidate,
} = require('./scripts/lib/playlist_pool');

const backup = fs.existsSync(POOLS_FILE) ? fs.readFileSync(POOLS_FILE, 'utf8') : null;

try {
  if (fs.existsSync(POOLS_FILE)) fs.unlinkSync(POOLS_FILE);

  // 1. Normalization & Beijing timezone time-of-day mapping
  assert.strictEqual(normalizePoolName('evening'), 'night');
  assert.strictEqual(normalizePoolName('sleep'), 'night');
  assert.strictEqual(normalizePoolName('morning'), 'morning');
  assert.strictEqual(normalizePoolName('sport'), 'morning');
  assert.strictEqual(getActivePoolNameForTime(new Date('2026-12-08T08:00:00+08:00')), 'morning');
  assert.strictEqual(getActivePoolNameForTime(new Date('2026-12-08T21:30:00+08:00')), 'night');
  console.log('✓ normalizePoolName / getActivePoolNameForTime');

  const sampleGroups = [
    { key: '晚安钢琴', name: '晚安钢琴', songCount: 20, untagged: false },
    { key: '深度助眠轻音', name: '深度助眠轻音', songCount: 15, untagged: false },
    { key: '杂项歌单', name: '杂项歌单', songCount: 18, untagged: false },
    { key: '清晨咖啡', name: '清晨咖啡', songCount: 12, untagged: false },
    { key: '(__untagged__)', name: '未分组', songCount: 5, untagged: true },
  ];

  // 2. Strict pool-only: empty pools never fall back to non-pool / untagged
  const r0 = resolvePoolCandidates(sampleGroups, 'night');
  assert.strictEqual(r0.source, 'empty');
  assert.strictEqual(r0.candidates.length, 0);
  console.log('✓ strict pool-only (no non-pool fallback)');

  // 3. Curated pool membership & invariant (cannot remove from last remaining pool)
  setPoolMembership('晚安钢琴', 'night', true);
  setPoolMembership('深度助眠轻音', 'night', true);
  setPoolMembership('清晨咖啡', 'morning', true);

  assert.throws(() => setPoolMembership('晚安钢琴', 'night', false), /必须属于/);
  // Can belong to both then remove from one
  setPoolMembership('晚安钢琴', 'morning', true);
  setPoolMembership('晚安钢琴', 'morning', false);
  assert.ok(!loadPools().pools.morning.includes('晚安钢琴'));

  const r1 = resolvePoolCandidates(sampleGroups, 'night');
  assert.strictEqual(r1.source, 'pool');
  assert.deepStrictEqual(r1.candidates.map(c => c.key), ['晚安钢琴', '深度助眠轻音']);

  // 4. Rotation wrap-around
  const p1 = pickNextCandidate(r1.candidates, '晚安钢琴');
  assert.strictEqual(p1.item.key, '深度助眠轻音');
  assert.strictEqual(p1.index, 1);
  const p2 = pickNextCandidate(r1.candidates, '深度助眠轻音');
  assert.strictEqual(p2.item.key, '晚安钢琴');
  assert.strictEqual(p2.index, 0);
  const p3 = pickNextCandidate(r1.candidates, '清晨咖啡');
  assert.strictEqual(p3.item.key, '晚安钢琴');
  console.log('✓ pool resolution & rotation');

  // 5. Move & delete helpers
  movePlaylistToPool('清晨咖啡', 'night');
  assert.ok(loadPools().pools.night.includes('清晨咖啡'));
  assert.ok(!loadPools().pools.morning.includes('清晨咖啡'));
  removePlaylistFromAllPools('清晨咖啡');
  assert.ok(!loadPools().pools.night.includes('清晨咖啡'));

  // 6. DJ fetch always inserts directly into pool
  const a1 = addFetchedPlaylistToPool('night', '静谧大提琴');
  assert.strictEqual(a1.added, true);
  assert.strictEqual(a1.pool, 'night');
  assert.strictEqual(loadPools().pools.night[0], '静谧大提琴');
  console.log('✓ move / remove / DJ direct-to-pool');

  console.log('ALL POOL TESTS PASSED');
} finally {
  if (backup !== null) fs.writeFileSync(POOLS_FILE, backup, 'utf8');
  else if (fs.existsSync(POOLS_FILE)) fs.unlinkSync(POOLS_FILE);
}
