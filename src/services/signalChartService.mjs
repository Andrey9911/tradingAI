import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const run = promisify(execFile);
const HOUR = 3600000;
const WIDTH = 960;
const TIMEFRAMES = { '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440 };
const escape = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const price = value => Number(value.toPrecision(7)).toLocaleString('en-US', {
  useGrouping: false, maximumFractionDigits: 20,
});
const timestamp = value => new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export function signalChartTime(ctx, now = Date.now()) {
  const message = ctx.message;
  const value = Number(message?.forward_origin?.date ?? message?.forward_date ?? message?.date);
  return Number.isFinite(value) && value > 0 && value * 1000 <= now ? value * 1000 : now;
}

function timeframeFromDescription(description) {
  return String(description || '').match(/\b(15m|30m|1h|4h|1d)\b/i)?.[1].toLowerCase() || '1h';
}

export async function loadSignalChartData({ bybit, symbol, description, postedAt, liquidity, token, gecko }) {
  const timeframe = timeframeFromDescription(description);
  const interval = TIMEFRAMES[timeframe];
  const period = interval * HOUR / 60;
  const anchor = Math.floor(postedAt / period) * period;
  const start = anchor - 35 * period;
  const end = Math.min(Date.now(), anchor + 6 * period - 1);
  const query = { start, end };
  let candles = await bybit.getKlines(symbol, interval === 1440 ? 'D' : String(interval), 42, query).catch(() => []);
  let source = 'Bybit Spot';
  if (!candles.length && token?.address && gecko) {
    const { normalizeGeckoNetwork } = await import('./geckoOhlcvService.mjs');
    const network = normalizeGeckoNetwork(token.chain);
    const pool = token.pairAddress || await gecko.getPoolAddress(network, token.address);
    if (pool) {
      const unit = interval < 60 ? 'minute' : interval === 1440 ? 'day' : 'hour';
      const aggregate = interval < 60 ? interval : interval === 1440 ? 1 : interval / 60;
      const rows = await gecko.fetchOhlcvCandles(network, pool, unit, aggregate, 42, Math.floor(end / 1000)).catch(() => []);
      candles = rows.map(([t, o, h, l, c]) => ({ t: t * 1000, o, h, l, c }));
      source = 'GeckoTerminal';
      liquidity = null;
    }
  }
  if (!candles.length) {
    candles = await bybit.getKlines(symbol, interval === 1440 ? 'D' : String(interval), 42, { ...query, category: 'linear' }).catch(() => []);
    source = 'Bybit Linear';
    liquidity = null;
  }
  return { symbol, source, timeframe, period, postedAt, candles, liquidity, start, end };
}

export function buildSignalChartHtml({ symbol, source, timeframe, period, postedAt, candles, liquidity, start, end }) {
  const valid = candles.filter(c => [c.t, c.o, c.h, c.l, c.c].every(Number.isFinite)
    && c.l > 0 && c.h >= Math.max(c.o, c.c) && c.l <= Math.min(c.o, c.c)
    && c.t >= start && c.t <= end).sort((a, b) => a.t - b.t);
  if (!valid.length) throw new Error('No OHLCV data available for signal chart');

  const clusters = ['bid', 'ask'].flatMap(side => (liquidity?.[side + 'Clusters'] || []).flatMap(cluster => {
    const low = Number(cluster.minPrice ?? cluster.price);
    const high = Number(cluster.maxPrice ?? cluster.price);
    if (!(low > 0 && high >= low && Number.isFinite(high))) return [];
    return [{ side, low, high, color: side === 'bid' ? '#39d6a0' : '#ff6578' }];
  }));
  const lows = [...valid.map(c => c.l), ...clusters.map(c => c.low)];
  const highs = [...valid.map(c => c.h), ...clusters.map(c => c.high)];
  const min = Math.min(...lows);
  const max = Math.max(...highs);
  const pad = Math.max((max - min) * 0.08, max * 0.0005);
  const bottom = Math.max(0, min - pad);
  const top = max + pad;
  const plotW = 782;
  const plotH = 390;
  const from = Math.min(valid[0].t, postedAt - period / 2);
  const to = Math.max(valid.at(-1).t + period, postedAt + period / 2);
  const x = time => (time - from) / (to - from) * plotW;
  const y = value => (top - value) / (top - bottom) * plotH;
  const box = (left, top, width, height, style = '', content = '') =>
    `<div style="position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;${style}">${content}</div>`;
  const grid = Array.from({ length: 6 }, (_, i) => {
    const value = top - (top - bottom) * i / 5;
    return box(0, y(value), plotW, 1, 'background:#2a3546') +
      box(plotW + 10, y(value) - 8, 116, 22, 'color:#b2bdce;font-size:15px', price(value));
  }).join('');
  const bands = clusters.map(c => {
    const highY = y(c.high);
    const lowY = y(c.low);
    return box(0, highY, plotW, Math.max(1, lowY - highY), `background:${c.color}22;border-top:1px solid ${c.color};border-bottom:1px solid ${c.color};`);
  }).join('');
  const width = Math.min(13, period / (to - from) * plotW * 0.62);
  const bars = valid.map(c => {
    const center = x(c.t + period / 2);
    const color = c.c >= c.o ? '#a7c4d9' : '#71829b';
    return box(center, y(c.h), 1, Math.max(1, y(c.l) - y(c.h)), 'background:' + color) +
      box(center - width / 2, y(Math.max(c.o, c.c)), width, Math.max(2, Math.abs(y(c.o) - y(c.c))), 'background:' + color);
  }).join('');
  const candle = valid.find(c => postedAt >= c.t && postedAt < c.t + period);
  const markerX = x(postedAt);
  const marker = box(markerX, 0, 1, plotH, 'border-left:2px dashed #f9ca69') +
    (candle ? box(markerX - 6, y(candle.c) - 6, 12, 12, 'border-radius:50%;background:#f9ca69;border:2px solid #101723') : '');
  const times = Array.from({ length: 4 }, (_, i) => {
    const t = from + (to - from) * i / 3;
    return box(x(t) - (i === 3 ? 90 : i === 0 ? 0 : 45), plotH + 12, 100, 22,
      'font-size:13px;color:#b2bdce;text-align:' + (i === 0 ? 'left' : i === 3 ? 'right' : 'center'),
      new Date(t).toISOString().slice(5, 16).replace('T', ' '));
  }).join('');
  const lists = ['bid', 'ask'].map(side => {
    const entries = clusters.filter(c => c.side === side).sort((a, b) => b.low - a.low);
    return `<section><strong class="${side}">${side === 'bid' ? 'BID · Покупатели' : 'ASK · Продавцы'}</strong><div class="ranges">${entries.length ? entries.map(c =>
      `<span>${price(c.low)}${c.high === c.low ? '' : ' – ' + price(c.high)}</span>`).join('') : (liquidity ? '<span>Нет обнаруженных кластеров</span>' : '<span>Данные отсутствуют</span>')}</div></section>`;
  }).join('');
  const rows = Math.max(1, ...['bid', 'ask'].map(side => Math.ceil(clusters.filter(c => c.side === side).length / 2)));
  const height = 650 + rows * 25;
  const captureText = liquidity?.capturedAt ? 'Снимок стакана · ' + timestamp(liquidity.capturedAt) : 'Стакан для этого рынка недоступен';
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}body{margin:0;background:#101723;color:#e8eef5;width:${WIDTH}px;height:${height}px;padding:24px;font:16px Arial,sans-serif}
  header{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}h1{font-size:31px;margin:0 0 4px}p{margin:0;color:#b2bdce}.post{color:#f9ca69;text-align:right;font-weight:bold;font-size:18px}
  .chart{position:relative;height:438px;width:100%;border-top:1px solid #2a3546}.key{display:flex;justify-content:space-between;gap:20px;font-size:14px;color:#b2bdce;margin-bottom:12px}
  .clusters{display:grid;grid-template-columns:1fr 1fr;gap:20px;border-top:1px solid #2a3546;padding-top:10px}.bid{color:#39d6a0}.ask{color:#ff6578}.ranges{display:grid;grid-template-columns:1fr 1fr;gap:5px;margin-top:6px;font-size:14px}
  </style></head><body><header><div><h1>${escape(symbol)} · ${escape(timeframe)}</h1><p>${escape(source)} · Цена (USD/USDT)</p></div><div class="post">● Пост · ${timestamp(postedAt)}<p style="font-size:13px;font-weight:normal;margin-top:5px">${candle ? 'Точка на цене закрытия свечи' : 'Свеча в момент поста отсутствует'}</p></div></header><div class="chart" role="img" aria-label="Свечной график с отметкой времени поста и ценовыми диапазонами стакана">${grid}${bands}${bars}${marker}${times}</div><div class="key"><span>${escape(captureText)}</span><span>Время графика · UTC</span></div><div class="clusters">${lists}</div></body></html>`;
  return { html, width: WIDTH, height };
}

export async function renderChartHtmlPng({html,width,height}) {
  if(typeof html!=='string'||html.length>5_000_000||!Number.isInteger(width)||!Number.isInteger(height)||width<100||height<100||width+height>10000)
    throw new RangeError('Invalid chart render dimensions');
  const dir = await mkdtemp(path.join(tmpdir(), 'signal-chart-'));
  try {
    const input = path.join(dir, 'chart.html');
    const output = path.join(dir, 'chart.png');
    await writeFile(input, html);
    const browser = process.env.CHROMIUM_PATH || (process.platform === 'win32'
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : 'chromium');
    await run(browser, [
      '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--hide-scrollbars',
      '--user-data-dir=' + path.join(dir, 'profile'), '--window-size=' + width + ',' + height,
      '--force-device-scale-factor=1', '--screenshot=' + output, pathToFileURL(input).href,
    ], { timeout: 30000, windowsHide: true });
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
  }
}

/** Existing signal chart uses the same local-only HTML screenshot renderer. */
export async function renderSignalChartPng(data) { return renderChartHtmlPng(buildSignalChartHtml(data)); }
