'use strict'
// Mirrors ai/server.py:synthesize/production_sampling, without importing Python.
// The loaded model's generate_defaults win over these fallbacks. No dev matrix knobs.
const PROFILE = Object.freeze({
  version: 'qwen-local-clone-v1',
  model: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base',
  dtype: 'bfloat16', attention: 'sdpa', language: 'English',
  x_vector_only_mode: false, serializedInference: true,
  temperature: 1.05, subtalker_temperature: 1.05,
  samplingSource: 'model.generate_defaults-with-fallback',
  samplingFallback: Object.freeze({ do_sample: true, top_k: 50, top_p: 1.0,
    repetition_penalty: 1.05, subtalker_dosample: true, subtalker_top_k: 50,
    subtalker_top_p: 1.0, max_new_tokens: 2048 }),
  referenceTransform: 'none', outputFormat: 'pcm_s16le_24000_mono_wav',
})
const { createHash } = require('node:crypto')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const PROFILE_DIGEST = digest(JSON.stringify(PROFILE))
module.exports = { PROFILE, PROFILE_DIGEST, digest }
