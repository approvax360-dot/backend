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
if (!process.env.OPENAI_API_KEY) {
  console.warn('[OpenAI] ⚠️  No API key found. AI features will fall back to pattern-based logic.');
}

// Single client instance
export const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY || 'dummy-key-for-fallback',
});

// Model configuration
export const DEFAULT_MODEL = 'gpt-4o-mini';

// Helper to check if AI is available
export const isAIAvailable = (): boolean => {
  return Boolean(process.env.OPENAI_API_KEY);
};
