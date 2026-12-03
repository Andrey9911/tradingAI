import assert from 'node:assert/strict';
import { matchesWatchedChannelQuery, publicChannelHandle } from '../src/services/watchedChannelService.mjs';

assert.equal(publicChannelHandle('https://t.me/example_channel/123'), '@example_channel');
assert.equal(matchesWatchedChannelQuery({ title: 'Биржевой Спекулянт' }, 'биржевой спекулянт'), true);
assert.equal(matchesWatchedChannelQuery({ title: 'Всё о рынке' }, 'все о'), true);
assert.equal(matchesWatchedChannelQuery({ username: 'market_speculator' }, 'SPECULATOR'), true);
assert.equal(matchesWatchedChannelQuery({ title: 'Новости крипты' }, 'биржевой'), false);

console.log('watchedChannelService tests passed');
