import { extractIntent, mergeIntentDraft } from './src/llm';

(async () => {
  const intent = await extractIntent('Send $1 to Nnanna in Nigeria', {});
  console.log('RAW INTENT:', JSON.stringify(intent, null, 2));
  const merged = mergeIntentDraft({}, intent);
  console.log('MERGED DRAFT:', JSON.stringify(merged, null, 2));
})();
