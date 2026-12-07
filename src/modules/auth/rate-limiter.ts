import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * In-memory fixed-window counter (single API instance). `hit` counts one attempt and throws 429 once the key has
 * used its allowance in the window. The message never says whether the account exists.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly limit: number, private readonly windowMs: number) {}

  /** Count an attempt; 429 if this key is already over the limit. */
  hit(key: string) {
    if (this.exceeded(key)) throw tooMany();
    this.record(key);
  }

  exceeded(key: string): boolean {
    return this.recent(key).length >= this.limit;
  }

  record(key: string) {
    const list = this.recent(key);
    list.push(Date.now());
    this.hits.set(key, list);
    if (this.hits.size > 10_000) this.prune();
  }

  reset() { this.hits.clear(); }

  private recent(key: string): number[] {
    const since = Date.now() - this.windowMs;
    return (this.hits.get(key) ?? []).filter((t) => t > since);
  }

  private prune() {
    for (const k of Array.from(this.hits.keys())) if (!this.recent(k).length) this.hits.delete(k);
  }
}

export function tooMany() {
  return new HttpException(
    { statusCode: 429, message: 'Too many attempts. Please wait a few minutes and try again.', error: 'Too Many Requests' },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}
