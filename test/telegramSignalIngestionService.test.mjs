import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  collectSignalCandidates,
  extractFourHourSetupSymbol,
  TelegramSignalIngestionService,
} from '../src/services/telegramSignalIngestionService.mjs';
import { publicChannelHandle } from '../src/services/watchedChannelService.mjs';

assert.equal(extractFourHourSetupSymbol('idea\n$init   4H\nwatch'), 'INIT');
assert.equal(extractFourHourSetupSymbol('$BTCUSDT\n4h'), 'BTCUSDT');
assert.equal(extractFourHourSetupSymbol('$INIT 1h'), null);
assert.equal(publicChannelHandle('https://t.me/example_channel/123'), '@example_channel');

const album = collectSignalCandidates([
  { id: 11, groupedId: 500n, message: '', media: { className: 'MessageMediaPhoto' } },
  { id: 10, groupedId: 500n, message: '$INIT\n4h setup' },
]);
assert.equal(album.length, 1);
assert.equal(album[0].messageId, '10');
assert.equal(album[0].symbol, 'INIT');

const storageDir = await mkdtemp(path.join(tmpdir(), 'tradingai-signals-'));
const createdRows = [];
const yieldedIds = [];
const messages = [
  { id: 105, groupedId: 700n, message: '', media: { className: 'MessageMediaPhoto' } },
  { id: 104, groupedId: 700n, message: '$INIT 4h\npossible setup' },
  { id: 103, message: 'ordinary channel update' },
  { id: 90, message: 'already processed boundary' },
  { id: 89, message: '$OLD 4h', media: { className: 'MessageMediaPhoto' } },
];

const fakeClient = {
  async getEntity(handle) { return { handle }; },
  async *iterMessages() {
    for (const message of messages) {
      yieldedIds.push(message.id);
      yield message;
    }
  },
  async downloadMedia(_message, { outputFile }) {
    await writeFile(outputFile, Buffer.from('jpeg'));
    return outputFile;
  },
};
const manager = {
  async runPersistentAction(action) { return action(fakeClient); },
};
const repository = {
  async getExistingMessageIds() { return new Set(['90']); },
  async createSignal(row) {
    createdRows.push(row);
    return { id: 'saved', ...row };
  },
};

try {
  const service = new TelegramSignalIngestionService({
    manager,
    repository,
    channelProvider: async () => [],
    storageDir,
  });
  const result = await service.scanChannel({ channelId: '12345', handle: '@setups' });

  assert.deepEqual(yieldedIds, [105, 104, 103, 90]);
  assert.deepEqual({ scanned: result.scanned, matched: result.matched, saved: result.saved }, {
    scanned: 3,
    matched: 1,
    saved: 1,
  });
  assert.equal(createdRows.length, 1);
  assert.equal(createdRows[0].channelId, '12345');
  assert.equal(createdRows[0].messageId, '104');
  assert.equal(createdRows[0].symbol, 'INIT');
  assert.equal(createdRows[0].direction, 'long');
  assert.equal(createdRows[0].entryPrice, 0);
  assert.equal(createdRows[0].status, 'ANALYZING');
  assert.match(createdRows[0].imagePath, /12345_104\.jpg$/);
} finally {
  await rm(storageDir, { recursive: true, force: true });
}

console.log('telegramSignalIngestionService tests passed');
