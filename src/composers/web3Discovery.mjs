import { makeWalletGraphUrl } from '../services/walletGraphView.mjs';
import { Composer, InlineKeyboard } from 'grammy';
import { AIService } from '../services/aiService.mjs';
import {
  TokenDiscoveryService,
  getTokenDiscoveryFilters,
} from '../services/tokenDiscoveryService.mjs';
import { WalletIntelService } from '../services/walletIntelService.mjs';
import { getRecentResearchData } from '../services/researchCacheService.mjs';

export const web3DiscoveryComposer = new Composer();

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function shortAddress(address) {
  if (!address) return '—';
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function formatUsd(value) {
  if (!Number.isFinite(value)) return '$0';
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(2)}`;
}

function tokenUrl(token) {
  if (token.pairAddress) {
    return `https://dexscreener.com/${encodeURIComponent(token.chain)}/${encodeURIComponent(token.pairAddress)}`;
  }
  if (token.address && token.chain === 'solana') {
    return `https://pump.fun/${encodeURIComponent(token.address)}`;
  }
  return null;
}

function verdictTag(verdict) {
  const v = String(verdict || '').toUpperCase();
  if (v === 'BUY' || v === 'ПОКУПАТЬ' || v === 'ПОКУПКА') return '🟢 ПОКУПАТЬ';
  if (v === 'SELL' || v === 'ПРОДАВАТЬ' || v === 'ПРОДАЖА') return '🔴 ПРОДАВАТЬ';
  if (v === 'AVOID' || v === 'ИЗБЕГАТЬ') return '🔴 ИЗБЕГАТЬ';
  return '🟡 ЖДАТЬ';
}

function riskTag(riskLevel) {
  if (riskLevel === 'UNKNOWN') return 'UNKNOWN';
  if (riskLevel === 'LOW') return 'LOW';
  if (riskLevel === 'HIGH') return 'HIGH';
  return 'MEDIUM';
}

function walletRiskTag(riskLevel) {
  if (riskLevel === 'LOW') return 'LOW';
  if (riskLevel === 'HIGH') return 'HIGH';
  if (riskLevel === 'UNKNOWN') return 'UNKNOWN';
  return 'MEDIUM';
}

function formatOptionalNumber(value, suffix = '') {
  if (!Number.isFinite(value)) return '—';
  return `${value}${suffix}`;
}

function extractFeatureValue(val, fallback = '') {
  if (!val) return fallback;
  if (typeof val === 'string') return val;
  if (typeof val === 'object') return val.value || val.name || fallback;
  return String(val);
}

function formatTechnicalAnalysis(ta) {
  if (!ta || !ta.timeframes || Object.keys(ta.timeframes).length === 0) return '';
  const parts = [];
  const tfKeys = ['30m', '1h', '4h', '1w'];
  for (const tf of tfKeys) {
    const item = ta.timeframes[tf];
    if (item && item.currentPrice !== null) {
      const rsiStr = item.rsi != null ? `RSI ${item.rsi}` : 'RSI —';
      const trendStr = item.trend ? item.trend.split(' ')[0] : 'Neutral';
      parts.push(`• <b>${tf}:</b> ${trendStr} | ${rsiStr}`);
    }
  }
  if (!parts.length) return '';
  return `📈 <b>ТА (GeckoTerminal):</b> ${parts.join(' | ')}\n`;
}

function formatWalletIntel(walletIntel) {
  if (!walletIntel) return 'WalletIntel: —\n';
  const distribution = walletIntel.holderDistribution || {};
  const cluster = walletIntel.fundingCluster || {};
  const clusterText = cluster.isClustered
    ? `общий источник (${escapeHtml(cluster.source || 'подтверждён перевод')})`
    : (cluster.isClustered === false && (!walletIntel.holderCoverage
      || walletIntel.holderCoverage.status === 'SAMPLED') ? 'cluster no' : 'cluster unknown');

  const sniperVal = extractFeatureValue(walletIntel.sniperBehavior, 'NONE');
  const patternVal = extractFeatureValue(walletIntel.transferPattern, 'unknown');

  return (
    `WalletIntel ${walletRiskTag(walletIntel.riskLevel)} | ${clusterText}\n` +
    `Age ${formatOptionalNumber(walletIntel.walletAgeDays, 'd')} | fund ${escapeHtml(walletIntel.firstFundingSource || 'unknown')} | connected ${formatOptionalNumber(walletIntel.connectedWallets)} | rugpulls ${formatOptionalNumber(walletIntel.previousRugpulls)}/${formatOptionalNumber(walletIntel.previousTokens)}\n` +
    `Dev ${escapeHtml(walletIntel.devWallet || '—')} | top holder ${formatOptionalPercent(distribution.topHolderPct)} | high supply ${formatOptionalNumber(distribution.highSupplyWallets)}\n` +
    `Sniper ${escapeHtml(sniperVal)} | ${escapeHtml(patternVal)} | PnL ${escapeHtml(walletIntel.realizedProfit || '—')} | top5 ${formatOptionalPercent(distribution.top5Pct)}\n` +
    `<i>${escapeHtml(walletIntel.summary || 'wallet intelligence unavailable')}</i>\n`
  );
}

function formatOptionalPercent(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}%` : '—';
}

function compactReason(reason) {
  const value = String(reason || '').trim();
  return value;
}

export async function runWeb3Discovery(ctx) {
  const filters = getTokenDiscoveryFilters(ctx);
  const discovery = new TokenDiscoveryService();
  const ai = new AIService();
  const walletIntel = new WalletIntelService();
  const loading = await ctx.reply('⏳ Сканирую DexScreener и GeckoTerminal…');
  let statusText = '🔎 <b>Web3 discovery scanner</b>\n';

  const updateStatus = async (line) => {
    try {
      statusText = `${statusText}\n${escapeHtml(line)}`.split('\n').slice(-10).join('\n');
      await ctx.api.editMessageText(loading.chat.id, loading.message_id, statusText, {
        parse_mode: 'HTML',
      });
    } catch {
      // Telegram может вернуть "message is not modified".
    }
  };

  try {
    const tokens = await discovery.discoverTopTokens(filters, updateStatus, ctx.session.isDisableFiltr);
    if (!tokens.length) {
      await ctx.api.deleteMessage(loading.chat.id, loading.message_id).catch(() => { });
      await ctx.reply(
        `<b>🧠 Web3 Intelligence</b>\n\nНет токенов после фильтров:\n` +
        `• liquidityUsd &gt; ${filters.liquidityUsd}\n` +
        `• число держателей: ${filters.holders.join('–')}${filters.allowUnknownHolders !== false ? ' или не подтверждено' : ''}\n` +
        `• volume24h &gt; ${filters.volume24h}\n` +
        `• ageMinutes &gt; ${filters.ageMinutes}`,
        { parse_mode: 'HTML' },
      );
      return;
    }

    await updateStatus(`✅ Top-${tokens.length} найден. Запускаю Wallet Intelligence…`);
    const onchainTokens = await walletIntel.analyzeTopTokens(tokens, updateStatus);

    const enriched = [];
    const researchContext = getRecentResearchData({ hours: 3, limit: 5 });
    if (researchContext.length) {
      await updateStatus(`📊 Подключаю short-term research context: ${researchContext.length} item(s).`);
    }

    for (const token of onchainTokens) {
      await updateStatus(`🤖 AI анализирует ${token.symbol || shortAddress(token.address)}…`);
      const relevantResearch = researchContext.filter((item) => {
        const haystack = `${item.summary || ''} ${(item.signals || []).join(' ')} ${(item.tokens || []).join(' ')}`.toLowerCase();
        const symbol = String(token.symbol || '').toLowerCase();
        const address = String(token.address || '').toLowerCase();
        return !symbol && !address ? true : haystack.includes(symbol) || haystack.includes(address) || researchContext.length <= 2;
      });
      const aiResult = await ai.evaluateDiscoveredToken(token, updateStatus, relevantResearch.length ? relevantResearch : researchContext.slice(0, 2));
      console.log(aiResult);

      enriched.push({ ...token, ai: aiResult });
    }

    let text = `<b>🧠 Web3 Intelligence: top-${enriched.length}</b>\n`;
    text += `<i>Источники: DexScreener, GeckoTerminal. Это AI-отчёт для ручного решения, не авто-торговля.</i>\n\n`;
    if (researchContext.length) {
      text += `<b>Research context:</b> ${researchContext.length} fresh item(s), last ${escapeHtml(researchContext[0].createdAt)}\n\n`;
    }
    text += `<b>Фильтры</b>: liquidityUsd &gt; ${filters.liquidityUsd}, держатели ${filters.holders.join('–')} (неизвестные ${filters.allowUnknownHolders !== false ? 'помечаются' : 'исключаются'}), volume24h &gt; ${filters.volume24h}, ageMinutes &gt; ${filters.ageMinutes}\n\n`;

    let chunks = [];
    let currentChunkText = text;
    let currentKeyboard = new InlineKeyboard();

    enriched.forEach((token, index) => {
      const url = tokenUrl(token);
      const name = escapeHtml(token.symbol || shortAddress(token.address));
      
      let tokenText = `🔹 <b>${index + 1}. ${name}</b> | <code>${escapeHtml(token.chain)}</code>\n`;
      tokenText += `<b>Verdict:</b> ${verdictTag(token.ai.verdict)} | <b>Risk:</b> ${riskTag(token.ai.riskLevel)}\n`;
      tokenText += `🔗 <code>${escapeHtml(shortAddress(token.address))}</code>\n`;
      tokenText += `💰 <b>MC:</b> ${formatUsd(token.marketCap)} | 💧 <b>Liq:</b> ${formatUsd(token.liquidityUsd)} | 📊 <b>Vol:</b> ${formatUsd(token.volume24h)}\n`;
      tokenText += `👥 <b>Держатели:</b> ${token.holderCount ?? 'нет данных'}${token.holderFilter === 'UNVERIFIED' ? ' (фильтр не подтверждён)' : ''} | 📈 <b>Сделки 24ч:</b> ${token.tradeCount24h ?? 'нет данных'} (${token.buys24h ?? '—'}/${token.sells24h ?? '—'}) | ⏱ ${Math.round(token.ageMinutes)}m\n`;
      tokenText += formatTechnicalAnalysis(token.technicalAnalysis);
      if (token.topTrades && token.topTrades.length > 0) {
        const tradesStr = token.topTrades.map(t => `${t.kind === 'buy' ? '🟢' : '🔴'} $${t.volumeUsd.toLocaleString('en-US', { maximumFractionDigits: 0 })}`).join(' ');
        tokenText += `🐋 <b>Top trades:</b> ${tradesStr}\n`;
      }
      tokenText += `🧠 <i>${escapeHtml(compactReason(token.ai.reason))}</i>\n`;
      tokenText += `<blockquote>${formatWalletIntel(token.walletIntel).trim()}</blockquote>\n`;
      const sample = token.walletIntel?.dexEvidence;
      if(sample) tokenText += `Smart Money: не подтверждено. В выборке ${sample.indexedSwaps} привязанных свопов; отправитель не равен владельцу.\n`;
      tokenText += '\n';

      if (currentChunkText.length + tokenText.length > 3900) {
        chunks.push({ text: currentChunkText, keyboard: currentKeyboard });
        currentChunkText = '';
        currentKeyboard = new InlineKeyboard();
      }

      currentChunkText += tokenText;
      
      const webAppUrl = ctx.chat?.type === 'private'
        ? makeWalletGraphUrl(process.env.WEB3_GRAPH_MINIAPP_URL, token) : null;
      if (webAppUrl) currentKeyboard.webApp(`📊 Анализ кошельков ${token.symbol || 'Token'}`, webAppUrl);
      if (url) {
        currentKeyboard.url(`🔗 Торговать ${name}`, url);
      }
      if (webAppUrl || url) currentKeyboard.row();
    });

    currentKeyboard.text('🔄 Обновить Web3 top-10', 'web3_refresh');
    chunks.push({ text: currentChunkText, keyboard: currentKeyboard });

    for (let i = 0; i < chunks.length; i++) {
      if (i === 0) {
        await ctx.api.editMessageText(loading.chat.id, loading.message_id, chunks[i].text, {
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: chunks[i].keyboard,
        });
      } else {
        await ctx.reply(chunks[i].text, {
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: chunks[i].keyboard,
        });
      }
    }
  } catch (err) {
    console.error('runWeb3Discovery', err);
    await ctx.api.deleteMessage(loading.chat.id, loading.message_id).catch(() => { });
    await ctx.reply(`❌ Ошибка Web3 discovery: ${escapeHtml(err.message)}`, {
      parse_mode: 'HTML',
    });
  }
}

web3DiscoveryComposer.callbackQuery('web3_refresh', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  await runWeb3Discovery(ctx);
});
