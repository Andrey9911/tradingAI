import assert from 'node:assert/strict';
import { parseResearchChannels, RESEARCH_TELEGRAM_CHANNELS, filterRecentKeywordPosts } from '../src/services/telegramScraperService.mjs';

assert.equal(parseResearchChannels(), RESEARCH_TELEGRAM_CHANNELS);
assert.deepEqual(parseResearchChannels(['@one', '@two']), ['@one', '@two']);
assert.deepEqual(parseResearchChannels('@one, @two'), ['@one', '@two']);

const now = Date.parse('2026-11-11T12:00:00.000Z');
const posts = [
  { channel: '@news', id: 1, date: new Date(now - 60_000).toISOString(), text: 'Bitcoin ETF approved' },
  { channel: '@news', id: 2, date: new Date(now - 5 * 60 * 60_000).toISOString(), text: 'Bitcoin ETF approved' },
  { channel: '@news', id: 3, date: new Date(now - 120_000).toISOString(), text: 'Unrelated post' },
  ...Array.from({ length: 6 }, (_, index) => ({
    channel: '@news', id: index + 4, date: new Date(now - (index + 2) * 60_000).toISOString(), text: 'Fed rate decision affects crypto',
  })),
];
const result = filterRecentKeywordPosts(posts, { now, keywords: ['bitcoin', 'ETF', 'Fed', 'crypto'] });
assert.equal(result.length, 5);
assert.deepEqual(result.map(post => post.id), [1, 4, 5, 6, 7]);
assert.ok(result.every(post => Date.parse(post.date) >= now - 4 * 60 * 60_000));

console.log('telegramScraperService tests passed');
