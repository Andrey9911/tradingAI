import { TelegramClientManager } from './TelegramClientManager.mjs';
import {EXTENDED_TRIGGERS} from './researchPipelineService.mjs';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export const RESEARCH_TELEGRAM_CHANNELS = [];

export function setResearchTelegramChannels(channels = []) {
  RESEARCH_TELEGRAM_CHANNELS.splice(
    0,
    RESEARCH_TELEGRAM_CHANNELS.length,
    ...channels.map(channel => typeof channel === 'string' ? channel : channel.handle).filter(Boolean),
  );
  return RESEARCH_TELEGRAM_CHANNELS;
}

const DEFAULT_NEWS_KEYWORDS = [
  'bitcoin', 'btc', 'ethereum', 'eth', 'crypto', 'cryptocurrency', ' крипто',
  'fed', 'fomc', 'powell', 'inflation', 'cpi', 'interest rate', 'rate cut',
  'sec', 'etf', 'hack', 'exploit', 'liquidation', 'war', 'sanction', 'tariff',
  'solana', 'xrp', 'stablecoin', 'exchange', 'listing', 'regulation',
];
const EXTENDED_NEWS_KEYWORDS = [...DEFAULT_NEWS_KEYWORDS, ...EXTENDED_TRIGGERS];

export function parseResearchChannels(value) {
  if (value === undefined) return RESEARCH_TELEGRAM_CHANNELS;
  if (Array.isArray(value)) return value;
  return String(value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

export function filterRecentKeywordPosts(posts, { now = Date.now(), hours = 4, limit = 5, keywords = DEFAULT_NEWS_KEYWORDS } = {}) {
  const cutoff = now - hours * 60 * 60 * 1000;
  const normalizedKeywords = keywords.map(keyword => String(keyword).trim().toLowerCase()).filter(Boolean);
  return posts
    .filter(post => {
      const timestamp = Date.parse(post.date);
      const text = String(post.text || '').toLowerCase();
      return Number.isFinite(timestamp) && timestamp <= now && timestamp >= cutoff
        && normalizedKeywords.some(keyword => text.includes(keyword));
    })
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
    .slice(0, Math.min(5, Math.max(0, limit)));
}

function messageText(message) {
  return String(message?.message || message?.text || '').trim();
}

function messageDateIso(message) {
  const date = Number(message?.date);
  if (!Number.isFinite(date) || date <= 0) return null;
  return new Date(date * 1000).toISOString();
}

export class TelegramScraperService {
  constructor({
    channels = parseResearchChannels(),
    perChannelDelayMs = Number(process.env.TELEGRAM_SCRAPER_CHANNEL_DELAY_MS || 800),
  } = {}) {
    this.channels = channels;
    this.perChannelDelayMs = Number.isFinite(perChannelDelayMs) && perChannelDelayMs >= 0 ? perChannelDelayMs : 800;
    this.lastErrors = [];
  }

  async fetchLatestPosts(channelsList = this.channels, limit = 10) {
    const channels = Array.isArray(channelsList) ? channelsList.filter(Boolean) : parseResearchChannels(channelsList);
    if (!channels.length) return [];
    
    const posts = [];
    const errors = [];
    await TelegramClientManager.runPersistentAction(async (client) => {
      for (const channel of channels) {
        try {
          const messages = await client.getMessages(channel, { limit: Number(limit) || 10 });
          messages
            .map(message => ({
              channel,
              id: message?.id ?? null,
              date: messageDateIso(message),
              text: messageText(message),
              views: Number.isFinite(Number(message?.views)) ? Number(message.views) : null,
              forwards: Number.isFinite(Number(message?.forwards)) ? Number(message.forwards) : null,
            }))
            .filter(post => post.text)
            .forEach(post => posts.push(post));
        } catch (err) {
          errors.push({ channel, message: err.message });
        }
        if (this.perChannelDelayMs > 0) await sleep(this.perChannelDelayMs);
      }
    });
    this.lastErrors = errors;
    return posts;
  }

  async fetchRecentKeywordPosts({ hours = 4, limit = 5, keywords } = {}) {
    if (!this.channels.length) return {};
    const posts = await this.fetchLatestPosts(this.channels, 50);
    return Object.fromEntries(filterRecentKeywordPosts(posts, { hours, limit, keywords }).map((post, index) => {
      const [title = 'Новость', ...descriptionLines] = post.text.split('\n');
      return [`news${index + 1}`, {
        title: title.slice(0, 180),
        description: (descriptionLines.join('\n').trim() || post.text).slice(0, 1800),
        date: post.date,
        channel: post.channel,
      }];
    }));
  }
}
