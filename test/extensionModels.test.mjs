import assert from 'node:assert/strict';
import test from 'node:test';
import { searchVisionModels, selectVisionModels } from '../src/services/modelRouting/catalog.mjs';

function visionModel(id, overrides = {}) {
  return {
    id,
    name: id,
    context_length: 262144,
    pricing: { prompt: '0', completion: '0' },
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    endpoints: ['/api/v1/chat/completions'],
    supported_parameters: ['max_tokens'],
    ...overrides,
  };
}

test('accepts the current catalog pricing format with omitted image and request fees', () => {
  const models = selectVisionModels([
    visionModel('google/gemma-4-31b-it:free'),
    visionModel('nvidia/nemotron-3.5-super-vl:free', { context_length: 1000000 }),
    visionModel('google/gemma-4-26b-a4b-it:free'),
  ]);
  assert.deepEqual(models.map(model => model.id), [
    'nvidia/nemotron-3.5-super-vl:free',
    'google/gemma-4-26b-a4b-it:free',
    'google/gemma-4-31b-it:free',
  ]);
  assert.deepEqual(models[0].pricing, { prompt: '0', completion: '0', image: '0', request: '0' });
});

test('accepts explicit zero fees but excludes paid or incompatible models', () => {
  const free = { prompt: '0', completion: '0', image: '0', request: 0 };
  const models = selectVisionModels([
    visionModel('test/valid:free', { pricing: free }),
    visionModel('test/paid'),
    ...['prompt', 'completion', 'image', 'request', 'internal_reasoning'].map(field =>
      visionModel(`test/paid-${field}:free`, { pricing: { ...free, [field]: '0.01' } })),
    visionModel('test/unknown-image:free', { pricing: { ...free, image: 'unknown' } }),
    visionModel('test/no-completion-price:free', { pricing: { prompt: '0' } }),
    visionModel('test/text-only:free', { architecture: { input_modalities: ['text'], output_modalities: ['text'] } }),
    visionModel('test/embedding:free', { architecture: { input_modalities: ['text', 'image'], output_modalities: ['embeddings'] } }),
    visionModel('test/no-chat:free', { endpoints: ['/api/v1/responses'] }),
    visionModel('test/no-max-tokens:free', { supported_parameters: ['temperature'] }),
    visionModel('test/short-context:free', { context_length: 1024 }),
  ]);
  assert.deepEqual(models.map(model => model.id), ['test/valid:free']);
});

test('search returns candidates from a successful catalog response and reports an empty result', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({ data: [visionModel('test/vision:free')] }),
  }));
  const result = await searchVisionModels();
  assert.equal(result.models[0].id, 'test/vision:free');
  assert.ok(Number.isFinite(Date.parse(result.checkedAt)));

  fetchMock.mock.mockImplementation(async () => ({ ok: true, json: async () => ({ data: [] }) }));
  await assert.rejects(searchVisionModels(), /нет подходящих бесплатных vision-моделей/);
});
