/** Pure event gate: nearby means distance to zone edge, not its center.
 * One episode across overlapping zones; rearm only after sustained exit.
 * Thresholds are configuration, not calibrated reversal probabilities. */
export function createPoiGate({approachAtr=0.5,exitMultiplier=1.5,exitHoldMs=60000,maxPriceAgeMs=90000}={}){
  if(!Number.isFinite(approachAtr)||approachAtr<=0||approachAtr>2||exitMultiplier<=1||exitHoldMs<0)throw new RangeError('Invalid POI gate configuration');
  let active=false,outsideSince=null,episode=0,lastAt=null,pinned=null,paused=false;
  const validZone=z=>[z.low,z.high].every(x=>Number.isFinite(x)&&x>0)&&z.low<=z.high;
  function step({price,priceAt,now,atr,zones=[]}){
    const valid=Number.isFinite(price)&&price>0&&Number.isSafeInteger(priceAt)&&priceAt<=now+5000&&now-priceAt<=maxPriceAgeMs&&(lastAt===null||priceAt>lastAt);
    if(!valid||(!pinned&&(!Number.isFinite(atr)||atr<=0||!zones.some(validZone)))){
      outsideSince=null; // no proof of sustained exit across a missing observation
      if(active&&!paused&&lastAt!==null&&now-lastAt>maxPriceAgeMs){paused=true;outsideSince=null;return {action:'PAUSE',reason:'STALE_DATA',episode,active,paused};}
      return {action:'NONE',reason:'INSUFFICIENT_DATA',episode,active,paused};
    }
    lastAt=priceAt;
    const known=pinned?.zones??zones.filter(validZone),entry=pinned?.entry??atr*approachAtr,exit=entry*exitMultiplier;
    const found=known.map(zone=>({zone,distance:Math.max(zone.low-price,price-zone.high,0)}))
      .sort((a,b)=>a.distance-b.distance||b.zone.timeframeMs-a.zone.timeframeMs);
    const nearest=found[0],common={nearest,entry,exit,episode,active,paused};
    if(!active&&nearest.distance<=entry){active=true;paused=false;outsideSince=null;episode++;pinned={zones:known.map(z=>({...z})),entry};return {...common,action:'START',episode,active,paused};}
    if(active){
      if(nearest.distance>exit){outsideSince??=now;if(now-outsideSince>=exitHoldMs){active=false;paused=false;outsideSince=null;pinned=null;return {...common,action:'STOP',reason:'LEFT_ZONE',active,paused};}}
      else {outsideSince=null;if(paused){paused=false;return {...common,action:'RESUME',active,paused};}}
    }
    return {...common,action:'NONE',active,paused};
  }
  return {step,state:()=>({active,episode,lastAt,outsideSince,paused})};
}
