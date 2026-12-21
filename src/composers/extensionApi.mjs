import { Router } from 'express';
import { createFootprintCache } from '../services/extensionFootprintCache.mjs';
import { runUserSignalAnalysis } from './signals.mjs';
import { supabase } from '../db/supabaseClient.mjs';
import { readVisionModels, saveVisionModels } from '../services/modelRouting/modelStore.mjs';
import { searchVisionModels } from '../services/modelRouting/catalog.mjs';
import { ModelRoutingError, routeOpenRouter } from '../services/modelRouting/transport.mjs';
import { logModelAnalysisFailure } from '../services/modelRouting/logger.mjs';

function requireExtensionToken(req, res, next) {
  const expected = process.env.EXTENSION_API_TOKEN;
  if (!expected) return res.status(503).json({ message: 'EXTENSION_API_TOKEN не задан на сервере.' });
  if (req.get('X-Extension-Token') !== expected) return res.status(401).json({ message: 'Неверный токен расширения.' });
  next();
}
function botContext(bot, userId) {
  const chat = { id: userId };
  return {
    from: { id: userId }, chat, session: {},
    api: bot.api,
    reply: (text, options) => bot.api.sendMessage(userId, text, options),
  };
}
export function createExtensionApiRouter(bot, { footprintCache = createFootprintCache() } = {}) {
  const router = Router();
  router.use(requireExtensionToken);
  router.get('/api/extension/link-status', async (req,res)=>{
    const owner=Number(process.env.OWNER_ID);
    if(!Number.isSafeInteger(owner)||owner<=0) return res.json({api:true,telegram:'SERVER_NOT_CONFIGURED'});
    if(typeof req.query.telegramUserId!=='string'||req.query.telegramUserId!==String(owner))
      return res.json({api:true,telegram:'OWNER_NOT_MATCHED'});
    try {
      const chat=await bot.api.getChat(owner,AbortSignal.timeout(5000));
      return res.json({api:true,telegram:chat?.id===owner && chat.type==='private'?'OWNER_CHAT_OK':'CHAT_UNVERIFIED'});
    } catch { return res.json({api:true,telegram:'CHAT_UNVERIFIED'}); }
  });
  router.get('/api/extension/footprint', async (_req,res)=>{
    try { return res.json({snapshot:await footprintCache.read()}); }
    catch { return res.status(500).json({message:'Не удалось прочитать кеш footprint.'}); }
  });
  router.put('/api/extension/footprint', async (req,res)=>{
    try { return res.json({snapshot:await footprintCache.write(req.body)}); }
    catch(err) {
      if(err instanceof RangeError || err instanceof TypeError)
        return res.status(400).json({message:'Некорректный снимок footprint.'});
      return res.status(500).json({message:'Не удалось записать кеш footprint.'});
    }
  });
  router.get('/api/extension/models', async (_req, res) => {
    try { res.json(await readVisionModels()); }
    catch (error) { res.status(500).json({ message: error.message }); }
  });
  router.post('/api/extension/models/search', async (_req, res) => {
    try { res.json(await searchVisionModels()); }
    catch (error) { res.status(502).json({ message: error.message }); }
  });
  router.put('/api/extension/models', async (req, res) => {
    try { res.json(await saveVisionModels(req.body?.activeModels)); }
    catch (error) { res.status(400).json({ message: error.message }); }
  });
  router.post('/api/extension/analyze', async (req, res) => {
    const userId = Number(process.env.OWNER_ID);
    const { ticker, description = '', direction = null, typeCoin = 'native', aiVerdict = '', macroData = null } = req.body || {};
    if (!userId || !ticker || !['native', 'token'].includes(typeCoin)) return res.status(400).json({ message: 'Некорректные параметры анализа.' });
    res.status(202).json({ accepted: true, message: 'Анализ запущен в Telegram.' });
    runUserSignalAnalysis(botContext(bot, userId), ticker, description, direction, typeCoin, { aiVerdict, macroData }).catch(() => logModelAnalysisFailure('extension_analysis'));
  });
  router.post('/api/extension/vision', async (req, res) => {
    const apiKey = process.env.OPENROUTER_API_KEY;
    const { image, ticker = '' } = req.body || {};
    if (!apiKey) return res.status(503).json({ message: 'На сервере не задан OPENROUTER_API_KEY для Vision AI.' });
    if (typeof image !== 'string' || !/^data:image\/jpeg;base64,/.test(image) || image.length > 7_500_000) {
      return res.status(400).json({ message: 'Нужен JPEG-снимок вкладки размером до 5 МБ.' });
    }
    try {
      const saved = await readVisionModels();
      const models = saved.activeModels.length ? saved.activeModels : (await searchVisionModels()).models.map((model) => model.id);
      const {value:verdict,model}=await routeOpenRouter({
        route:'vision',operation:'extension_vision',apiKey,models,
        request:{messages:[{role:'user',content:[
          {type:'text',text:`Проанализируй только видимую торговую диаграмму ${ticker ? `для ${ticker}` : ''}. Кратко на русском: тренд, ключевые уровни, паттерны, риск и нейтральный вердикт. Не давай финансовых гарантий.`},
          {type:'image_url',image_url:{url:image}},
        ]}],max_tokens:700},
      });
      return res.json({verdict,model});
    } catch (error) {
      res.status(502).json({message:error instanceof ModelRoutingError
        ? `Не удалось запросить Vision AI: ${error.message}.` : 'Не удалось подготовить список моделей для Vision AI.'});
    }
  });
  router.get('/api/extension/signals', async (req, res) => {
    const userId = Number(req.query.telegramUserId);
    if (!userId || userId !== Number(process.env.OWNER_ID)) return res.status(403).json({ message: 'Доступен только архив владельца.' });
    const query = String(req.query.query || '').trim();
    let request = supabase.from('trade_signals').select('id,symbol,side,verdict,risk,ai_reason,created_at,status').eq('telegram_user_id', userId).eq('status', 'analyzed').order('created_at', { ascending: false }).limit(100);
    if (query) request = request.or(`symbol.ilike.%${query}%,verdict.ilike.%${query}%`);
    const { data, error } = await request;
    if (error) return res.status(500).json({ message: 'Не удалось получить архив.' });
    res.json({ signals: data || [] });
  });
  return router;
}
