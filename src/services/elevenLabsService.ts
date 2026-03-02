/**
 * ElevenLabs TTS Service
 *
 * Provides text-to-speech via ElevenLabs API with in-memory caching
 * for frequently used phrases (ERNE clarification questions, confirmations).
 */

import { ElevenLabsClient } from '@elevenlabs/elevenlabs-js';

const apiKey = process.env.ELEVENLABS_API_KEY;
const defaultVoiceId = process.env.ELEVENLABS_VOICE_ID || 'JBFqnCBsd6RMkjVDRZzb';
const defaultModelId = process.env.ELEVENLABS_MODEL_ID || 'eleven_flash_v2_5';

let client: ElevenLabsClient | null = null;

if (apiKey && apiKey !== 'your-elevenlabs-api-key-here') {
  client = new ElevenLabsClient({ apiKey });
  console.log('[ElevenLabs] ✅ Client initialized');
} else {
  console.warn('[ElevenLabs] ⚠️  No API key found. TTS features disabled.');
}

export function isTTSAvailable(): boolean {
  return client !== null;
}

// Simple LRU cache: hash → { buffer, timestamp }
const audioCache = new Map<string, { buffer: Buffer; createdAt: number }>();
const CACHE_MAX_SIZE = 50;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function cacheKey(text: string, voiceId: string): string {
  // Simple hash: text + voice
  return `${voiceId}::${text.trim().toLowerCase()}`;
}

function pruneCache(): void {
  if (audioCache.size <= CACHE_MAX_SIZE) return;
  const now = Date.now();
  for (const [key, entry] of audioCache.entries()) {
    if (now - entry.createdAt > CACHE_TTL_MS) {
      audioCache.delete(key);
    }
  }
  // If still over limit, remove oldest
  if (audioCache.size > CACHE_MAX_SIZE) {
    const oldest = [...audioCache.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
    const toRemove = oldest.slice(0, audioCache.size - CACHE_MAX_SIZE);
    for (const [key] of toRemove) {
      audioCache.delete(key);
    }
  }
}

/**
 * Convert text to speech and return an MP3 buffer.
 * Results are cached for identical text+voice combinations.
 */
export async function textToSpeech(
  text: string,
  voiceId: string = defaultVoiceId,
  modelId: string = defaultModelId
): Promise<Buffer> {
  if (!client) {
    throw new Error('ElevenLabs TTS is not configured');
  }

  const key = cacheKey(text, voiceId);
  const cached = audioCache.get(key);
  if (cached && Date.now() - cached.createdAt < CACHE_TTL_MS) {
    return cached.buffer;
  }

  const audioStream = await client.textToSpeech.convert(voiceId, {
    text,
    modelId,
    outputFormat: 'mp3_44100_128',
  });

  // Collect stream into Buffer
  const chunks: Uint8Array[] = [];
  for await (const chunk of audioStream) {
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks);

  // Cache it
  audioCache.set(key, { buffer, createdAt: Date.now() });
  pruneCache();

  return buffer;
}

/**
 * Pre-warm cache with common ERNE phrases (call at server startup).
 */
export async function prewarmCache(): Promise<void> {
  if (!client) return;

  const commonPhrases = [
    'Who should I assign this task to?',
    'When should this be completed by?',
    'Task created successfully.',
    'Here\'s what I\'ve set up. Review the details and confirm when ready.',
    'I need a bit more information to set this up.',
  ];

  console.log('[ElevenLabs] Pre-warming TTS cache...');
  let cached = 0;
  for (const phrase of commonPhrases) {
    try {
      await textToSpeech(phrase);
      cached++;
    } catch (err: any) {
      console.warn(`[ElevenLabs] Failed to cache: "${phrase.substring(0, 40)}..." - ${err.message}`);
    }
  }
  console.log(`[ElevenLabs] Cached ${cached}/${commonPhrases.length} phrases`);
}
