/**
 * Placeholder for a future VLM screenshot analysis.
 * TODO: replace the deterministic result with a validated vision-model response.
 *
 * @returns {Promise<{direction:'long',entry_price:number,poi_low:null,poi_high:null,status:'ANALYZING'}>}
 */
export async function analyzeSignalImageStub({ imagePath, symbol, rawText }) {
  void imagePath;
  void symbol;
  void rawText;
  return {
    direction: 'long',
    entry_price: 0,
    poi_low: null,
    poi_high: null,
    status: 'ANALYZING',
  };
}
