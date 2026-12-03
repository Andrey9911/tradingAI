import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LocalSignalStore } from '../src/db/localSignalStore.mjs';

const directory = await mkdtemp(path.join(os.tmpdir(), 'signal-store-test-'));
let online = false;
let rows = [];
const client = {
  from() {
    let operation = 'select', payload, ignore, filters = [];
    const query = {
      select() { return this; }, limit() { return this; }, order() { return this; },
      eq(key, value) { filters.push([key, value]); return this; },
      update(value) { operation = 'update'; payload = value; return this; },
      upsert(value, options) { operation = 'upsert'; payload = value; ignore = options.ignoreDuplicates; return this; },
      single() { return this; }, maybeSingle() { return this; },
      then(resolve, reject) {
        if (!online) return Promise.resolve({ error: { message: 'fetch failed' } }).then(resolve, reject);
        let data = rows.filter(row => filters.every(([key, value]) => String(row[key]) === String(value)));
        if (operation === 'upsert') {
          const existing = rows.find(row => row.channel_id === payload.channel_id && row.message_id === payload.message_id);
          if (existing && ignore) data = null;
          else if (existing) { Object.assign(existing, payload); data = existing; }
          else { data = { ...payload }; rows.push(data); }
        } else if (operation === 'update') {
          data = data[0]; if (data) Object.assign(data, payload);
        }
        return Promise.resolve({ data }).then(resolve, reject);
      },
    };
    return query;
  },
};
const options = { client, filename: path.join(directory, 'store.json'), healthTtlMs: 0 };
try {
  const store = new LocalSignalStore(options);
  const signal = await store.write({ channel_id: 1, message_id: 2, status: 'WAITING', symbol: 'BTCUSDT' }, 'create');
  assert.equal((await store.waiting()).length, 1);
  await store.update(signal.id, { status: 'EXPIRED' });
  assert.equal((await store.waiting()).length, 0);
  const restarted = new LocalSignalStore(options);
  assert.deepEqual([...await restarted.existing(1)], ['2']);
  online = true;
  assert.equal(await restarted.ensureConnection(), true);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'EXPIRED');
  await restarted.ensureConnection();
  assert.equal(rows.length, 1);
  online = false;
  const duplicate = await restarted.write({ channel_id: 1, message_id: 2, status: 'WAITING' }, 'create');
  assert.equal(duplicate.status, 'EXPIRED');
  console.log('localSignalStore tests passed');
} finally {
  await rm(directory, { recursive: true, force: true });
}
