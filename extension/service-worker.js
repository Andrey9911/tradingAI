import { startFootprint,stopFootprint,footprintState } from './footprint/socket.mjs';
const DEFAULT_SETTINGS = { apiBaseUrl: 'http://localhost:3333', extensionToken: '', telegramUserId: '' };

async function settings() {
  const stored = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('Не найдена активная вкладка.');
  return tab;
}

async function api(path, options = {}) {
  const config = await settings();
  if (!config.extensionToken) throw new Error('Укажите токен расширения в настройках.');
  let response;
  try {
    response = await fetch(`${config.apiBaseUrl.replace(/\/$/, '')}${path}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'X-Extension-Token': config.extensionToken, ...(options.headers || {}) },
    });
  } catch {
    throw new Error(`Нет соединения с сервером: ${config.apiBaseUrl}. Запустите bot-сервер и проверьте адрес в настройках.`);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || 'Сервер вернул ошибку.');
  return payload;
}

// Save only normalized public frames in bounded batches through the existing authenticated API.
let flowSaved=null,flowSaving=null,flowSaveError=null;
async function persistFlow(){
  if(flowSaving)return flowSaving;
  const session=footprintState().flow;
  if(!session||!session.frames.length)return;
  const key=session.symbol+':'+session.startedAt;
  const after=flowSaved?.key===key?flowSaved.endMs:0;
  const frames=session.frames.filter(f=>f.endMs>after);
  const statusChanged=flowSaved?.key!==key||flowSaved?.status!==session.status;
  if(!frames.length&&!statusChanged)return;
  flowSaving=(async()=>{
    try{
      const {symbol,exchange,market,volumeUnit,startedAt,status,reason}=session;
      for(let i=0;i<Math.max(1,frames.length);i+=60){
        const part=frames.slice(i,i+60);
        await api('/api/extension/order-flow',{method:'POST',body:JSON.stringify({symbol,exchange,market,volumeUnit,startedAt,status,reason,frames:part}),signal:AbortSignal.timeout(8000)});
        flowSaved={key,endMs:part.at(-1)?.endMs??after,status};
      }
      flowSaveError=null;
    }catch{flowSaveError='История не сохранена: проверь настройки и доступность сервера.';}
    finally{flowSaving=null;}
  })();
  return flowSaving;
}
async function poiApi(path='',method='GET',payload={}){
  const cfg=await settings(),telegramUserId=String(cfg.telegramUserId??'');
  return api('/api/extension/poi-watch'+path+(method==='GET'?'?'+new URLSearchParams({telegramUserId}):''),{
    method,...(method==='GET'?{}:{body:JSON.stringify({...payload,telegramUserId})}),signal:AbortSignal.timeout(12000)
  });
}
let poiArmed=null;
async function rememberPoiArmed(value){
  if(poiArmed!==value){poiArmed=value;await chrome.storage.local.set({poiArmed:value});}
}
async function activeLiveState(){
  // Recover server state after popup/service-worker restart. If a previously
  // armed watch is unreachable do not pretend a local manual session is running.
  if(poiArmed===null){const saved=await chrome.storage.local.get('poiArmed');poiArmed=!!saved.poiArmed;}
  try{
    const {state}=await poiApi();
    await rememberPoiArmed(!!state.watch);
    if(poiArmed)return state;
  }catch(e){if(poiArmed)throw e;}
  return liveState();
}
function liveState(){
  const state=footprintState();
  if(state.flow)state.flow={...state.flow,frames:state.flow.frames.slice(-900)};
  return {...state,flowSaveError};
}
setInterval(()=>{void persistFlow();},15000);

async function getDomTree(tabId) {
  await chrome.debugger.attach({ tabId }, '1.3');
  try {
    await chrome.debugger.sendCommand({ tabId }, 'DOM.enable');
    const { root } = await chrome.debugger.sendCommand({ tabId }, 'DOM.getDocument', { depth: 4, pierce: true });
    const described = await chrome.debugger.sendCommand({ tabId }, 'DOM.describeNode', { nodeId: root.nodeId, depth: 2, pierce: true });
    return { root, describedNode: described.node };
  } finally {
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }
}

async function ensureContentScript(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: 'PING' }); }
  catch { await chrome.scripting.executeScript({ target: { tabId }, files: ['content/selector.js'] }); }
}

function parseInvestingPrice(html) {
  const match = html.match(/data-test="instrument-header-details"[\s\S]{0,300}?>([\d,.]+)/i) || html.match(/last_last[^>]*>\s*([\d,.]+)/i);
  return match ? match[1].replace(/,/g, '') : null;
}

async function macroData() {
  const { macroCache } = await chrome.storage.local.get('macroCache');
  if (macroCache?.updatedAt && Date.now() - macroCache.updatedAt < 15 * 60 * 1000) return macroCache.data;
  const pages = { oil: 'https://www.investing.com/commodities/brent-oil', gold: 'https://www.investing.com/commodities/gold' };
  const entries = await Promise.all(Object.entries(pages).map(async ([key, url]) => {
    try { const html = await (await fetch(url, { headers: { 'Accept-Language': 'en-US,en;q=0.9' }, credentials: 'omit' })).text(); return [key, { price: parseInvestingPrice(html), source: 'Investing.com' }]; }
    catch { return [key, { price: null, source: 'Investing.com' }]; }
  }));
  const data = Object.fromEntries(entries);
  await chrome.storage.local.set({ macroCache: { data, updatedAt: Date.now() } });
  return data;
}


chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message.type) {
      case 'GET_SETTINGS': sendResponse({ ok: true, settings: await settings() }); break;
      case 'SAVE_SETTINGS':
        await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...message.settings } });
        sendResponse({ ok: true }); break;
      case 'OPEN_MODELS_PAGE':
        await chrome.tabs.create({ url: chrome.runtime.getURL('models/models.html') });
        sendResponse({ ok: true }); break;
      case 'GET_MODELS': sendResponse({ ok: true, data: await api('/api/extension/models') }); break;
      case 'SEARCH_MODELS': sendResponse({ ok: true, data: await api('/api/extension/models/search', { method: 'POST' }) }); break;
      case 'SAVE_MODELS': sendResponse({ ok: true, data: await api('/api/extension/models', { method: 'PUT', body: JSON.stringify({ activeModels: message.activeModels, freeRouterEnabled: message.freeRouterEnabled }) }) }); break;
      case 'ANALYZE_SCREENSHOT': {
        const result = await api('/api/extension/vision', { method: 'POST', body: JSON.stringify(message.payload) });
        sendResponse({ ok: true, verdict: result.verdict, model: result.model }); break;
      }
      case 'ANALYZE_SIGNAL': {
        const result = await api('/api/extension/analyze', { method: 'POST', body: JSON.stringify(message.payload) });
        sendResponse({ ok: true, result }); break;
      }
      case 'DETECT_CURRENT_TOKEN': {
        const tab = await activeTab();
        if (!/^https?:/.test(tab.url || '')) throw new Error('Откройте сайт с графиком в соседней вкладке.');
        await ensureContentScript(tab.id);
        const result = await chrome.tabs.sendMessage(tab.id, { type: 'DETECT_TOKEN' });
        sendResponse({ ok: true, token: result.token }); break;
      }
      case 'CAPTURE_TAB': {
        const tab = await activeTab();
        const image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
        sendResponse({ ok: true, image }); break;
      }
      case 'GET_EXTENSION_LINK_STATUS': {
        const config=await settings();
        const q=new URLSearchParams({telegramUserId:config.telegramUserId});
        sendResponse({ok:true,status:await api('/api/extension/link-status?'+q)});break;
      }
      case 'LIVE_FOOTPRINT_PREFILL': {
        const tab=await activeTab();
        const url=new URL(tab.url);
        if (!['www.coinglass.com','coinglass.com'].includes(url.hostname) || url.protocol!=='https:' ||
            !/^\/footprint(?:\/[A-Za-z0-9-]+)?\/?$/.test(url.pathname)) {sendResponse({ok:true,context:{}});break;}
        const [result]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>{
          const label=document.querySelector('.TopBar_pairLab__9jlwV')?.textContent?.trim().toUpperCase()??'';
          const symbol=label.match(/^([A-Z0-9]{2,20})\s*\/?\s*USDT(?:\.P|\s+PERP)?$/)?.[1];
          const options=new Set([...document.querySelectorAll('.ui_selBox__EKSfz')].map(node=>{
            const text=(node.querySelector('button[aria-expanded], [role="combobox"], [aria-selected="true"]')?.textContent??node.textContent??'').trim();
            const match=text.match(/^(\d+)\s*(m|min|h|d|м|ч|д)$/i);
            return match?Number(match[1])*({h:60,d:1440,'ч':60,'д':1440}[match[2].toLowerCase()]??1):null;
          }).filter(Boolean));
          return {symbol:symbol?symbol+'USDT':'',intervalMin:options.size===1?[...options][0]:null};
        }});
        sendResponse({ok:true,context:result?.result??{}});break;
      }
      case 'LIVE_POI_ARM': {
        stopFootprint();await persistFlow();
        const {state}=await poiApi('','PUT',{symbol:message.symbol,intervalMin:message.intervalMin,approachAtr:message.approachAtr});
        await rememberPoiArmed(!!state.watch);sendResponse({ok:true,state});break;
      }
      case 'LIVE_FOOTPRINT_START': {
        const active=await activeLiveState();
        if(active.watch)throw new Error('Сначала останови ожидание POI (кнопка «Стоп»).');
        await persistFlow();startFootprint(message.symbol,message.intervalMin);sendResponse({ok:true,state:liveState()});break;
      }
      case 'LIVE_FOOTPRINT_STOP': {
        stopFootprint();await persistFlow();const active=await activeLiveState();
        if(active.watch){await poiApi('/stop','POST');await rememberPoiArmed(false);}
        sendResponse({ok:true,state:liveState()});break;
      }
      case 'LIVE_FOOTPRINT_STATE': sendResponse({ok:true,state:await activeLiveState()});break;
      case 'LIVE_ORDER_FLOW_HISTORY': {
        const q=new URLSearchParams({symbol:message.symbol});
        sendResponse({ok:true,data:await api('/api/extension/order-flow?'+q)});break;
      }
      case 'LIVE_ORDER_FLOW_SAVE': {
        const active=await activeLiveState();
        if(active.watch){const {error}=await poiApi('/save','POST');sendResponse({ok:true,error});break;}
        await persistFlow();sendResponse({ok:true,error:flowSaveError});break;
      }
      case 'LIVE_FOOTPRINT_SAVE': {
        const current=(await activeLiveState()).snapshot;
        if(!current || current.symbol!==message.symbol || current.intervalMin!==message.intervalMin)
          throw new Error('Для этой пары и таймфрейма ещё нет сделок. Запусти сбор.');
        const data=await api('/api/extension/footprint',{method:'PUT',body:JSON.stringify(current)});
        await persistFlow();
        sendResponse({ok:true,data});break;
      }
      case 'LIVE_FOOTPRINT_CACHE':
        sendResponse({ok:true,data:await api('/api/extension/footprint')});break;
      case 'GET_MACRO': sendResponse({ ok: true, data: await macroData() }); break;
      case 'GET_ARCHIVE': {
        const config = await settings();
        const query = new URLSearchParams({ telegramUserId: config.telegramUserId, query: message.query || '' });
        sendResponse({ ok: true, archive: await api(`/api/extension/signals?${query}`) }); break;
      }
      case 'GET_DOM_TREE': {
        const tab = await activeTab();
        if (!/^https?:/.test(tab.url || '')) throw new Error('Откройте обычную веб-страницу (http/https).');
        sendResponse({ ok: true, tree: await getDomTree(tab.id), title: tab.title, url: tab.url }); break;
      }
      case 'START_PICKER': {
        const tab = await activeTab();
        await ensureContentScript(tab.id);
        await chrome.tabs.sendMessage(tab.id, { type: 'START_PICKER' });
        sendResponse({ ok: true }); break;
      }
      case 'STOP_PICKER': {
        const tab = await activeTab();
        await chrome.tabs.sendMessage(tab.id, { type: 'STOP_PICKER' });
        sendResponse({ ok: true }); break;
      }
      case 'ELEMENT_PICKED':
        await chrome.storage.session.set({ selectedElement: message.payload });
        sendResponse({ ok: true }); break;
      default: throw new Error('Неизвестная команда.');
    }
  })().catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
})
