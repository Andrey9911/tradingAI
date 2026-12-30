import path from 'node:path';
import {NewMessage} from 'telegram/events/index.js';
import {EditedMessage} from 'telegram/events/EditedMessage.js';
import {TelegramClientManager} from '../TelegramClientManager.mjs';
import {listWatchedChannels,resolveWatchedChannelEntity} from '../watchedChannelService.mjs';
import {createTelegramNewsIngestion} from './telegramIngestion.mjs';
import {createTelegramNewsStateStore} from './telegramStateStore.mjs';

/** Explicitly start only after the owner has enabled this feature. No auth/login creation. */
export function createProjectTelegramNewsIngestion({onPost,storeFile,...options}={}){
  const file=storeFile||path.join(process.env.DATA_DIR||path.join(process.cwd(),'data'),'news-telegram-ingestion.json');
  return createTelegramNewsIngestion({
    ...options,
    manager:TelegramClientManager,
    listChannels:listWatchedChannels,
    resolveChannel:resolveWatchedChannelEntity,
    createNewMessageEvent:()=>new NewMessage({incoming:true}),
    createEditedMessageEvent:()=>new EditedMessage({incoming:true}),
    canRun:()=>TelegramClientManager.hasSessionFile(),
    store:createTelegramNewsStateStore(file),
    onPost,
  });
}
