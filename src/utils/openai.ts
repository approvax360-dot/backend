/**
 * OpenAI Client - Centralized Configuration
 * 
 * CONTRACT:
 * - Single client instance
 * - Graceful degradation if API key missing
 * - All ERNE AI features must import from here
 */

import OpenAI from 'openai';

// Validate API key presence
const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) {
  console.warn('[OpenAI] ⚠️  No API key found. AI features will fall back to pattern-based logic.');
} else {
  const maskedKey = apiKey.length > 12 
    ? apiKey.substring(0, 7) + '...' + apiKey.substring(apiKey.length - 4)
    : '***';
  console.log(`[OpenAI] ✅ API key loaded (${apiKey.length} chars): ${maskedKey}`);
  console.log(`[OpenAI] 🤖 Model: gpt-4o-mini`);
}

// Single client instance
export const openai = new OpenAI({
  apiKey: apiKey || 'dummy-key-for-fallback',
});

// Model configuration
export const DEFAULT_MODEL = 'gpt-4o-mini';

// Helper to check if AI is available
export const isAIAvailable = (): boolean => {
  return Boolean(apiKey);
};
