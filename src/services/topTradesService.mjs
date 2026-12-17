function addressKey(value, network) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const address = value.trim();
  return network === 'solana' || network === 'ton' ? address : address.toLowerCase();
}

export function normalizeIndexedSwap(attrs, network, tokenAddress) {
  const target = addressKey(tokenAddress, network);
  const from = addressKey(attrs?.from_token_address, network);
  const to = addressKey(attrs?.to_token_address, network);
  const actor = addressKey(attrs?.tx_from_address, network);
  const txId = typeof attrs?.tx_hash === 'string' ? attrs.tx_hash.trim() : '';
  const atSec = Date.parse(attrs?.block_timestamp) / 1000;
  if (!target || !actor || !from || !to || from === to || !txId || !Number.isFinite(atSec) || atSec <= 0) return null;
  const side = attrs.kind;
  if ((side !== 'buy' || to !== target) && (side !== 'sell' || from !== target)) return null;
  return { kind: 'indexed_swap', provider: 'geckoterminal', network, tokenAddress: target,
    side, actor, actorRole: 'transaction_sender', txId, atSec };
}

/**
 * Сервис получения и анализа топ недавних транзакций (Whale Trades)
 * Использует сделки из GeckoTerminal, не переводит ERC-20 transfer в BUY/SELL.
 */

/**
 * Получение топ-5 крупных сделок по токену
 * 
 * @param {Object} tokenData - Объект данных токена (содержит chain, address, pairAddress, etc.)
 * @param {number} [_priceUsd] - Не используется; сохранён для совместимости вызовов.
 * @param {number} [timeoutMs] - Таймаут запроса в миллисекундах
 * @returns {Promise<Array<{ kind: 'buy'|'sell', volumeUsd: number, amount: number }>>}
 */
export async function getTopTrades(tokenData, _priceUsd, timeoutMs = 8000) {
  if (!tokenData || !tokenData.address) return [];
  const chain = String(tokenData.chain || '').toLowerCase().trim();
  const tokenAddress = tokenData.address;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const network = chain === 'sol' || chain === 'solana' ? 'solana'
      : ['robinhood', 'robinhood-chain', 'rh-evm'].includes(chain) ? 'robinhood' : chain;
    const url = `https://api.geckoterminal.com/api/v2/networks/${network}/tokens/${tokenAddress}/trades`;
    
    const res = await fetch(url, {
      headers: {
        accept: 'application/json;version=20230203',
        'user-agent': 'tradingai-top-trades/1.0',
      },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const json = await res.json();
    const trades = json?.data || [];

    return trades.map(trade => {
      const attrs = trade.attributes ?? {};
      const evidence = normalizeIndexedSwap(attrs, network, tokenAddress);
      return evidence ? {
        kind: evidence.side,
        volumeUsd: parseFloat(attrs.volume_in_usd || '0'),
        amount: parseFloat((evidence.side === 'buy' ? attrs.to_token_amount : attrs.from_token_amount) || '0'),
        evidence,
      } : null;
    }).filter(row => row && Number.isFinite(row.volumeUsd) && row.volumeUsd > 0)
      .sort((left, right) => right.volumeUsd - left.volumeUsd)
      .slice(0, 5);
  } catch (err) {
    console.warn(`⚠️ Error fetching top trades for ${tokenAddress}: ${err.message}`);
    return [];
  } finally {
    clearTimeout(timeout);
  }
}
