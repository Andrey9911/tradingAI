/** All detector thresholds are provisional, not calibrated reversal probabilities. */
export const DEFAULT_FLOW_CONFIG=Object.freeze({
  windowSec:5, baselineWindows:12, minBaselineWindows:3,
  highRateRatio:2, fadeRatio:0.65, oppositeGrowthRatio:1.5,
  minDominance:0.15, maxImpactBps:2, minLevelShare:0.35,
  minClusterRatio:2, refillFraction:0.3, minConsumptionFraction:0.5,
  lowActivityRatio:0.5, maxBookAgeMs:2000, reorderMs:1500,
  maxFrames:900, maxPriceLevels:256, maxTrades:150000, maxPending:25000,
  maxDepth:50, maxGapMs:10000, maxClockSkewMs:5000,
  imbalanceRatio:3, stackedLevels:3, tickSize:null
});
export const FLOW_WINDOWS=Object.freeze([1,3,5,15,30,60]);
export const median=values=>{
  if(!values.length)return null;
  const a=[...values].sort((x,y)=>x-y), i=Math.floor(a.length/2);
  return a.length%2?a[i]:(a[i-1]+a[i])/2;
};
