# Plan: Add rate limiting to the public API

## Context

The public API currently has **no rate limiting**. A single client caused a 40-minute
partial outage last week by retrying in a tight loop. We want per-key limits with
clear `429` responses and a `Retry-After` header.

## Approach

1. Add a token-bucket limiter in `src/middleware/rateLimit.ts`.
2. Store buckets in Redis so limits are shared across all API pods.
3. Return `429 Too Many Requests` with `Retry-After` when a bucket is empty.
4. Expose limits per plan tier:
   - Free: 60 requests/minute
   - Pro: 600 requests/minute
     - Burst of up to 2x for 10 seconds
   - Enterprise: configurable

## Files to change

| File | Change |
|------|--------|
| `src/middleware/rateLimit.ts` | New token-bucket middleware |
| `src/server.ts` | Register middleware before routing |
| `config/limits.yaml` | Per-tier limits |

## Tasks

- [x] Confirm tier limits with product
- [ ] Implement middleware
- [ ] Add integration tests with a fake clock
- [ ] Roll out behind the `rate_limit_enabled` flag

```ts
export function rateLimit(opts: LimitOptions): Middleware {
  return async (req, res, next) => { /* ... */ };
}
```

> Note: we will *not* rate limit internal service-to-service traffic.

---

See the [incident report](https://example.com/incidents/1234) for background.
