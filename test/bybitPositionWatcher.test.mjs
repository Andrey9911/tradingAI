import assert from 'node:assert/strict';
import test from 'node:test';
import { BybitPositionWatcher } from '../src/services/bybitPositionWatcher.mjs';

function watcher(callbacks = {}) {
  return new BybitPositionWatcher({
    apiKey: 'key',
    apiSecret: 'secret',
    restClient: {},
    ...callbacks,
  });
}

test('seedPositions prevents false OPEN events after restart', async () => {
  let opened = 0;
  const instance = watcher({ onOpen: () => { opened += 1; } });
  instance.seedPositions([{ symbol: 'BTCUSDT', positionIdx: 0, size: '1', stopLoss: '90000' }]);

  const event = await instance.handlePositionEvent({
    symbol: 'BTCUSDT', positionIdx: 0, size: '1', stopLoss: '90000', side: 'Buy',
  });

  assert.equal(event, null);
  assert.equal(opened, 0);
});

test('detects OPEN and CLOSE with symbol_positionIdx cache key', async () => {
  const events = [];
  const instance = watcher({
    onOpen: position => events.push(`open:${position.positionIdx}`),
    onClose: (position, previous) => events.push(`close:${position.positionIdx}:${previous.size}`),
  });

  assert.equal(await instance.handlePositionEvent({ symbol: 'ETHUSDT', positionIdx: 1, size: '2', side: 'Buy' }), 'OPEN');
  assert.equal(await instance.handlePositionEvent({ symbol: 'ETHUSDT', positionIdx: 2, size: '3', side: 'Sell' }), 'OPEN');
  assert.equal(await instance.handlePositionEvent({ symbol: 'ETHUSDT', positionIdx: 1, size: '0', side: '' }), 'CLOSE');
  assert.deepEqual(events, ['open:1', 'open:2', 'close:1:2']);
  assert.equal(instance.positions.has('ETHUSDT_2'), true);
});

test('classifies size and stop-loss updates', async () => {
  const events = [];
  const instance = watcher({ onUpdate: (_position, _previous, event) => events.push(event) });
  instance.seedPositions([{ symbol: 'SOLUSDT', positionIdx: 0, size: '4', stopLoss: '' }]);

  assert.equal(await instance.handlePositionEvent({ symbol: 'SOLUSDT', positionIdx: 0, size: '5', stopLoss: '' }), 'ADD');
  assert.equal(await instance.handlePositionEvent({ symbol: 'SOLUSDT', positionIdx: 0, size: '3', stopLoss: '' }), 'PARTIAL_CLOSE');
  assert.equal(await instance.handlePositionEvent({ symbol: 'SOLUSDT', positionIdx: 0, size: '3', stopLoss: '100' }), 'SL_UPDATED');
  assert.deepEqual(events, ['ADD', 'PARTIAL_CLOSE', 'SL_UPDATED']);
});
