/**
 * ERNE Caching Utility
 * 
 * Provides intelligent caching for:
 * - Parsed entity extraction results
 * - User lookups
 * - Project lookups
 * - AI proposal results
 */

interface CacheEntry<T> {
  value: T;
  timestamp: number;
  ttl: number;
}

class ERNECache {
  private cache = new Map<string, CacheEntry<any>>();
  private readonly DEFAULT_TTL = 5 * 60 * 1000; // 5 minutes
  private readonly USER_TTL = 10 * 60 * 1000; // 10 minutes (users change less frequently)
  private readonly AI_TTL = 2 * 60 * 1000; // 2 minutes (AI results)

  /**
   * Generate cache key from input
   */
  private generateKey(prefix: string, ...parts: (string | null | undefined)[]): string {
    const cleanParts = parts
      .filter(p => p !== null && p !== undefined)
      .map(p => String(p).toLowerCase().trim());
    return `${prefix}:${cleanParts.join(':')}`;
  }

  /**
   * Get cached value
   */
  get<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;

    const now = Date.now();
    if (now - entry.timestamp > entry.ttl) {
      this.cache.delete(key);
      return null;
    }

    return entry.value as T;
  }

  /**
   * Set cached value
   */
  set<T>(key: string, value: T, ttl?: number): void {
    this.cache.set(key, {
      value,
      timestamp: Date.now(),
      ttl: ttl || this.DEFAULT_TTL,
    });
  }

  /**
   * Cache user lookup result
   */
  cacheUser(organizationId: string, name: string, userId: string, userName: string): void {
    const key = this.generateKey('user', organizationId, name);
    this.set(key, { id: userId, name: userName }, this.USER_TTL);
  }

  /**
   * Get cached user lookup
   */
  getCachedUser(organizationId: string, name: string): { id: string; name: string } | null {
    const key = this.generateKey('user', organizationId, name);
    return this.get(key);
  }

  /**
   * Cache project lookup result
   */
  cacheProject(organizationId: string, projectName: string, projectId: string, projectFullName: string): void {
    const key = this.generateKey('project', organizationId, projectName);
    this.set(key, { id: projectId, name: projectFullName }, this.USER_TTL);
  }

  /**
   * Get cached project lookup
   */
  getCachedProject(organizationId: string, projectName: string): { id: string; name: string } | null {
    const key = this.generateKey('project', organizationId, projectName);
    return this.get(key);
  }

  /**
   * Cache AI proposal result (with input hash)
   */
  cacheAIProposal(inputHash: string, proposal: any): void {
    const key = this.generateKey('ai_proposal', inputHash);
    this.set(key, proposal, this.AI_TTL);
  }

  /**
   * Get cached AI proposal
   */
  getCachedAIProposal(inputHash: string): any | null {
    const key = this.generateKey('ai_proposal', inputHash);
    return this.get(key);
  }

  /**
   * Generate hash for input text (simple hash for caching)
   */
  hashInput(text: string): string {
    // Simple hash function (not cryptographically secure, but fast)
    let hash = 0;
    const normalized = text.toLowerCase().trim();
    for (let i = 0; i < normalized.length; i++) {
      const char = normalized.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return Math.abs(hash).toString(36);
  }

  /**
   * Clear all cache entries
   */
  clear(): void {
    this.cache.clear();
  }

  /**
   * Clear expired entries
   */
  cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache.entries()) {
      if (now - entry.timestamp > entry.ttl) {
        this.cache.delete(key);
      }
    }
  }

  /**
   * Get cache stats
   */
  getStats(): { size: number; keys: string[] } {
    return {
      size: this.cache.size,
      keys: Array.from(this.cache.keys()),
    };
  }
}

// Singleton instance
export const erneCache = new ERNECache();

// Cleanup expired entries every minute
setInterval(() => {
  erneCache.cleanup();
}, 60 * 1000);
