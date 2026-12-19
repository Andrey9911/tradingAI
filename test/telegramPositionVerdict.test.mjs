import test from 'node:test';
import assert from 'node:assert/strict';
import {makeTelegramPositionVerdict} from '../src/services/telegramPositionVerdict.mjs';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));

test('one Telegram message gets elapsed updates and final replaces progress last',{timeout:500},async()=>{
  let simulated=0, release, signalTick;
  const ticked=new Promise(r=>{signalTick=r;});
  const edits=[];
  const api={
    sendMessage:async (chat,text)=>{assert.match(text,/загрузка вердикта.*0 с/);simulated=1000;return {message_id:5};},
    editMessageText:async (chat,id,text)=>{
      assert.equal(id,5);edits.push(text);
      if (text.includes('загрузка')) signalTick();
    },
  };
  const report=makeTelegramPositionVerdict(api,1,{everyMs:5,now:()=>simulated});
  const job=report({symbol:'BTCUSDT',side:'SHORT',run:()=>new Promise(r=>{release=r;})});
  await ticked; release('Вердикт готов');
  await job;
  const count=edits.length;
  await sleep(20);
  assert.equal(edits.length,count);
  assert.match(edits[0],/загрузка вердикта.*[1-9] с/);
  assert.match(edits.at(-1),/Вердикт готов/);
});

test('if the Telegram placeholder was deleted, deliver final as a new message',async()=>{
  const sent=[];
  const api={
    sendMessage:async (_,text)=>{sent.push(text);return {message_id:5};},
    editMessageText:async()=>{throw new Error('message to edit not found');},
  };
  const report=makeTelegramPositionVerdict(api,1);
  await report({symbol:'BTCUSDT',side:'SHORT',run:async()=>'Вердикт готов'});
  assert.equal(sent.length,2);
  assert.match(sent[1],/Вердикт готов/);
});

test('placeholder timeout does not stall analysis, final still gets posted',async()=>{
  let calls=0;
  const api={
    sendMessage:async (_,text)=>{
      calls++;
      if (calls===1) return new Promise(()=>{});
      assert.match(text,/Вердикт готов/);
    },
    editMessageText:async()=>assert.fail('no placeholder to edit'),
  };
  await makeTelegramPositionVerdict(api,1,{requestMs:12})({symbol:'BTCUSDT',side:'SHORT',run:async()=>'Вердикт готов'});
  assert.equal(calls,2);
});

test('failed analysis replaces the loading status with an explicit fallback',async()=>{
  let final;
  const api={sendMessage:async()=>({message_id:3}),editMessageText:async(_,__,text)=>{final=text;}};
  await makeTelegramPositionVerdict(api,1)({symbol:'BTCUSDT',side:'LONG',run:async()=>{throw new Error('upstream');}});
  assert.match(final,/Вердикт недоступен/);
});

test('API rate limit retries final edit without posting a duplicate',async()=>{
  let edits=0,sends=0;
  const api={
    sendMessage:async()=>{sends++;return {message_id:3};},
    editMessageText:async(_,__,text)=>{
      assert.match(text,/Вердикт готов/);
      if (++edits===1) throw {parameters:{retry_after:0.006}};
    },
  };
  await makeTelegramPositionVerdict(api,1,{maxBackoffMs:50})(
    {symbol:'BTCUSDT',side:'LONG',run:async()=>'Вердикт готов'});
  assert.deepEqual([sends,edits],[1,2]);
});
