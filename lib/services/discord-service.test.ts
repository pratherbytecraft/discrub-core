import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DiscordService, searchVariants, resetRateLimitState, getRateLimitCooldownMs, setRateLimitListener, RATE_LIMIT_DEFAULTS, RATE_LIMIT_WAIT_NOTICE_MS, NETWORK_FAILURE_STREAK_THRESHOLD, rateLimitWaitFloor } from './discord-service.ts';
import { setSleepImplementation } from '../utils/common-utils.ts';
import {
  mockUser,
  mockGuild,
  mockTextChannel,
  mockMessage,
  mockRole,
  createMockMessages,
  mockSuccessResponse,
  mockErrorResponse,
  mockRateLimitResponse,
  mockHtmlRateLimitResponse,
  mockGlobalRateLimitResponse,
} from '../__tests__/test-fixtures.ts';
import {
  mockFetchSuccess,
  mockFetchError,
  clearAllMocks,
} from '../__tests__/test-utils.ts';
import { AppSettings, SearchCriteria } from '../types/discrub-types.ts';
import { HasType, QueryStringParam, ReactionType } from '../enum/discord-enum.ts';

describe('DiscordService', () => {
  let service: DiscordService;
  const testAuth = 'test-auth-token';
  const testUserId = '123456789';
  const testGuildId = '987654321';
  const testChannelId = '555666777';
  const testMessageId = '111222333';

  beforeEach(() => {
    service = new DiscordService();
    clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Constructor', () => {
    it('should initialize with default settings when no settings provided', () => {
      const defaultService = new DiscordService();
      expect(defaultService.searchDelaySecs).toBe(0);
      expect(defaultService.deleteDelaySecs).toBe(0);
      expect(defaultService.delayModifierSecs).toBe(0);
    });

    it('should initialize with provided settings', () => {
      const settings: AppSettings = {
        searchDelay2: 2,
        deleteDelay2: 3,
        delayModifier2: 1,
      } as AppSettings;
      const customService = new DiscordService(settings);
      expect(customService.searchDelaySecs).toBe(2);
      expect(customService.deleteDelaySecs).toBe(3);
      expect(customService.delayModifierSecs).toBe(1);
    });

    it('should set correct Discord API endpoints', () => {
      expect(service.DISCORD_API_URL).toBe('https://discord.com/api/v10');
      expect(service.DISCORD_USERS_ENDPOINT).toBe('https://discord.com/api/v10/users');
      expect(service.DISCORD_GUILDS_ENDPOINT).toBe('https://discord.com/api/v10/guilds');
      expect(service.DISCORD_CHANNELS_ENDPOINT).toBe('https://discord.com/api/v10/channels');
    });

    it('should not have a hardcoded user agent', () => {
      expect((service as any).userAgent).toBeUndefined();
    });
  });

  describe('HTTP Methods', () => {
    describe('GET requests', () => {
      it('should make GET request with correct headers', async () => {
        const mockFetch = mockFetchSuccess(mockUser);
        vi.stubGlobal('fetch', mockFetch);

        await service.getUser(testAuth, testUserId);

        expect(mockFetch).toHaveBeenCalledWith(
          `${service.DISCORD_USERS_ENDPOINT}/${testUserId}`,
          expect.objectContaining({
            method: 'GET',
            headers: expect.objectContaining({
              'Content-Type': 'application/json',
              authorization: testAuth,
            }),
          })
        );
      });

      it('should return data on successful GET request', async () => {
        vi.stubGlobal('fetch', mockFetchSuccess(mockUser));

        const result = await service.getUser(testAuth, testUserId);

        expect(result.success).toBe(true);
        expect(result.status).toBe(200);
        expect(result.data).toEqual(mockUser);
      });

      it('should handle GET request with no data (204)', async () => {
        const mockFetch = vi.fn().mockResolvedValue({
          ok: true,
          status: 204,
        });
        vi.stubGlobal('fetch', mockFetch);

        const result = await service.deleteMessage(testAuth, testMessageId, testChannelId);

        expect(result.success).toBe(true);
        expect(result.data).toBeUndefined();
      });
    });

    describe('POST requests', () => {
      it('should make POST request with correct headers and body', async () => {
        const mockFetch = mockFetchSuccess({});
        vi.stubGlobal('fetch', mockFetch);

        const body = { recipient_id: testUserId };
        await service.createDm(testAuth, testUserId);

        expect(mockFetch).toHaveBeenCalledWith(
          `${service.DISCORD_USERS_ENDPOINT}/@me/channels`,
          expect.objectContaining({
            method: 'POST',
            headers: expect.objectContaining({
              'Content-Type': 'application/json',
              authorization: testAuth,
            }),
            body: JSON.stringify(body),
          })
        );
      });

      it('should handle POST request without body', async () => {
        const mockFetch = mockFetchSuccess({});
        vi.stubGlobal('fetch', mockFetch);

        await service.createDm(testAuth, testUserId);

        expect(mockFetch).toHaveBeenCalled();
      });
    });

    describe('PATCH requests', () => {
      it('should make PATCH request with correct headers and body', async () => {
        const mockFetch = mockFetchSuccess(mockMessage);
        vi.stubGlobal('fetch', mockFetch);

        const updateProps = { content: 'Updated message' };
        await service.editMessage(testAuth, testMessageId, updateProps, testChannelId);

        expect(mockFetch).toHaveBeenCalledWith(
          `${service.DISCORD_CHANNELS_ENDPOINT}/${testChannelId}/messages/${testMessageId}`,
          expect.objectContaining({
            method: 'PATCH',
            headers: expect.objectContaining({
              'Content-Type': 'application/json',
              authorization: testAuth,
            }),
            body: JSON.stringify(updateProps),
          })
        );
      });

      it('should return updated data on successful PATCH', async () => {
        const updatedMessage = { ...mockMessage, content: 'Updated' };
        vi.stubGlobal('fetch', mockFetchSuccess(updatedMessage));

        const result = await service.editMessage(
          testAuth,
          testMessageId,
          { content: 'Updated' },
          testChannelId
        );

        expect(result.success).toBe(true);
        expect(result.data).toEqual(updatedMessage);
      });
    });

    describe('DELETE requests', () => {
      it('should make DELETE request with correct headers', async () => {
        const mockFetch = mockFetchSuccess(undefined);
        vi.stubGlobal('fetch', mockFetch);

        await service.deleteMessage(testAuth, testMessageId, testChannelId);

        expect(mockFetch).toHaveBeenCalledWith(
          `${service.DISCORD_CHANNELS_ENDPOINT}/${testChannelId}/messages/${testMessageId}`,
          expect.objectContaining({
            method: 'DELETE',
            headers: expect.objectContaining({
              'Content-Type': 'application/json',
              authorization: testAuth,
            }),
          })
        );
      });

      it('should return success on successful DELETE', async () => {
        vi.stubGlobal('fetch', mockFetchSuccess(undefined));

        const result = await service.deleteMessage(testAuth, testMessageId, testChannelId);

        expect(result.success).toBe(true);
      });
    });

    // PUT helper landed alongside addReaction + pinMessage as the
    // counterpart to existing post/patch/delete. Same withRetry path
    // (429 backoff transparent), no auto-applied withDelay because
    // typical callers loop with their own pacing.
    describe('PUT requests', () => {
      it('should make PUT request with correct headers (no body)', async () => {
        const mockFetch = mockFetchSuccess(undefined);
        vi.stubGlobal('fetch', mockFetch);

        await service.pinMessage(testAuth, testChannelId, testMessageId);

        expect(mockFetch).toHaveBeenCalledWith(
          `${service.DISCORD_CHANNELS_ENDPOINT}/${testChannelId}/pins/${testMessageId}`,
          expect.objectContaining({
            method: 'PUT',
            headers: expect.objectContaining({
              authorization: testAuth,
            }),
          })
        );
      });

      it('should return success: true on 204 PUT (typical for pins / reactions)', async () => {
        vi.stubGlobal('fetch', mockFetchSuccess(undefined));

        const result = await service.pinMessage(testAuth, testChannelId, testMessageId);

        expect(result.success).toBe(true);
      });

      it('should surface success: false / status 403 (e.g. 50-pin cap)', async () => {
        const mockFetch = vi.fn(() =>
          Promise.resolve({
            ok: false,
            status: 403,
            json: async () => ({ message: 'Maximum number of pins reached' }),
          } as unknown as Response)
        );
        vi.stubGlobal('fetch', mockFetch);

        const result = await service.pinMessage(testAuth, testChannelId, testMessageId);

        expect(result.success).toBe(false);
        expect(result.status).toBe(403);
      });
    });
  });

  describe('Rate Limiting (429 Handling)', () => {
    // These run without the #279 wait floor so short real waits keep them fast.
    beforeEach(() => {
      service = new DiscordService(undefined, { rateLimit: { waitFloorSecs: [] } });
    });

    it('should retry after rate limit with retry_after value', async () => {
      const retryAfter = 0.1; // 100ms for fast testing
      let callCount = 0;
      const mockFetch = vi.fn(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(mockRateLimitResponse(retryAfter));
        }
        return Promise.resolve(mockSuccessResponse(mockUser));
      });
      vi.stubGlobal('fetch', mockFetch);

      const startTime = Date.now();
      const result = await service.getUser(testAuth, testUserId);
      const elapsed = Date.now() - startTime;

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockUser);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(elapsed).toBeGreaterThanOrEqual(retryAfter * 1000 * 0.9); // Allow 10% margin
    });

    it('should handle multiple consecutive rate limits', async () => {
      const retryAfter = 0.05; // 50ms
      let callCount = 0;
      const mockFetch = vi.fn(() => {
        callCount++;
        if (callCount <= 3) {
          return Promise.resolve(mockRateLimitResponse(retryAfter));
        }
        return Promise.resolve(mockSuccessResponse(mockUser));
      });
      vi.stubGlobal('fetch', mockFetch);

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('should extract retry_after from response JSON', async () => {
      const retryAfter = 0.1;
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(mockRateLimitResponse(retryAfter))
        .mockResolvedValueOnce(mockSuccessResponse(mockUser));
      vi.stubGlobal('fetch', mockFetch);

      const waitSpy = vi.spyOn(await import('../utils/common-utils.ts'), 'wait');

      await service.getUser(testAuth, testUserId);

      expect(waitSpy).toHaveBeenCalledWith(retryAfter);
    });
  });

  describe('Network failure streaks', () => {
    it('fires onNetworkFailureStreak once the threshold of thrown fetches is reached', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
      const onStreak = vi.fn();
      service.onNetworkFailureStreak = onStreak;

      for (let i = 0; i < NETWORK_FAILURE_STREAK_THRESHOLD - 1; i++) {
        const result = await service.getUser(testAuth, testUserId);
        expect(result).toEqual({ success: false });
      }
      expect(onStreak).not.toHaveBeenCalled();

      await service.getUser(testAuth, testUserId);
      expect(onStreak).toHaveBeenCalledTimes(1);
      expect(onStreak).toHaveBeenCalledWith(NETWORK_FAILURE_STREAK_THRESHOLD);

      // Every further thrown fetch keeps reporting, with the growing count.
      await service.getUser(testAuth, testUserId);
      expect(onStreak).toHaveBeenLastCalledWith(NETWORK_FAILURE_STREAK_THRESHOLD + 1);
    });

    it('resets the streak on any HTTP response, even a failing one', async () => {
      const mockFetch = vi.fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(mockErrorResponse(403))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'));
      vi.stubGlobal('fetch', mockFetch);
      const onStreak = vi.fn();
      service.onNetworkFailureStreak = onStreak;

      for (let i = 0; i < 5; i++) await service.getUser(testAuth, testUserId);

      expect(onStreak).not.toHaveBeenCalled();
    });
  });

  describe('Rate limit storms (#254)', () => {
    // Instant sleep that records every requested wait (ms) so the tests
    // assert pacing without real time passing.
    let sleeps: number[];
    beforeEach(() => {
      sleeps = [];
      setSleepImplementation(async (ms) => { sleeps.push(ms); });
      resetRateLimitState();
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      setSleepImplementation();
      resetRateLimitState();
    });

    it('keeps status 429 and uses the Retry-After header when the body is not JSON', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(mockHtmlRateLimitResponse(3))
        .mockResolvedValueOnce(mockSuccessResponse(mockUser));
      vi.stubGlobal('fetch', mockFetch);
      const onRateLimit = vi.fn();
      service.onRateLimit = onRateLimit;

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(onRateLimit).toHaveBeenCalledWith(3, expect.objectContaining({ source: 'header', consecutive: 1, global: false, capped: false }));
      expect(sleeps).toContain(3000);
    });

    it('falls back to the default wait when a non-JSON 429 has no Retry-After header', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(mockHtmlRateLimitResponse(null))
        .mockResolvedValueOnce(mockSuccessResponse(mockUser));
      vi.stubGlobal('fetch', mockFetch);
      const onRateLimit = vi.fn();
      service.onRateLimit = onRateLimit;

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(true);
      expect(onRateLimit).toHaveBeenCalledWith(RATE_LIMIT_DEFAULTS.defaultWaitSecs, expect.objectContaining({ source: 'default' }));
      expect(sleeps).toContain(RATE_LIMIT_DEFAULTS.defaultWaitSecs * 1000);
    });

    it('prefers the JSON retry_after over the header and reports the global flag', async () => {
      const response = mockGlobalRateLimitResponse(2);
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(response)
        .mockResolvedValueOnce(mockSuccessResponse(mockUser));
      vi.stubGlobal('fetch', mockFetch);
      const onRateLimit = vi.fn();
      service.onRateLimit = onRateLimit;

      await service.getUser(testAuth, testUserId);

      expect(onRateLimit).toHaveBeenCalledWith(2, expect.objectContaining({ source: 'json', global: true, scope: 'global' }));
    });

    it('gives up with status 429 + rateLimited when retry_after exceeds maxWaitSecs', async () => {
      const mockFetch = vi.fn().mockResolvedValue(mockRateLimitResponse(600));
      vi.stubGlobal('fetch', mockFetch);
      const onRateLimit = vi.fn();
      const onExceeded = vi.fn();
      service.onRateLimit = onRateLimit;
      service.onRateLimitExceeded = onExceeded;

      const result = await service.getUser(testAuth, testUserId);

      expect(result).toEqual({ success: false, status: 429, rateLimited: true, retryAfter: 600 });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(onRateLimit).not.toHaveBeenCalled();
      expect(onExceeded).toHaveBeenCalledWith(expect.objectContaining({ capped: true, retryAfter: RATE_LIMIT_DEFAULTS.maxWaitSecs, consecutive: 1 }));
      // The shared cooldown is still armed (capped to maxWaitSecs) so the
      // next request backs off instead of piling on.
      expect(getRateLimitCooldownMs()).toBeGreaterThan(RATE_LIMIT_DEFAULTS.maxWaitSecs * 1000 - 1000);
    });

    it('gives up after maxConsecutive 429s on one request', async () => {
      const mockFetch = vi.fn().mockResolvedValue(mockHtmlRateLimitResponse(1));
      vi.stubGlobal('fetch', mockFetch);
      const onRateLimit = vi.fn();
      const onExceeded = vi.fn();
      service.onRateLimit = onRateLimit;
      service.onRateLimitExceeded = onExceeded;

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(false);
      expect(result.status).toBe(429);
      expect(result.rateLimited).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(RATE_LIMIT_DEFAULTS.maxConsecutive);
      expect(onRateLimit).toHaveBeenCalledTimes(RATE_LIMIT_DEFAULTS.maxConsecutive - 1);
      expect(onExceeded).toHaveBeenCalledWith(expect.objectContaining({ consecutive: RATE_LIMIT_DEFAULTS.maxConsecutive, capped: false }));
    });

    it('honors per-instance rateLimit options', async () => {
      const tuned = new DiscordService(undefined, { rateLimit: { maxConsecutive: 2, defaultWaitSecs: 0.5, waitFloorSecs: [] } });
      const mockFetch = vi.fn().mockResolvedValue(mockHtmlRateLimitResponse(null));
      vi.stubGlobal('fetch', mockFetch);
      const onRateLimit = vi.fn();
      tuned.onRateLimit = onRateLimit;

      const result = await tuned.getUser(testAuth, testUserId);

      expect(result.rateLimited).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(onRateLimit).toHaveBeenCalledWith(0.5, expect.anything());
    });

    it('floors each consecutive 429 wait at 1, 2, 4, 8, 16 s and honors a longer retry_after (#279)', async () => {
      expect(RATE_LIMIT_DEFAULTS.waitFloorSecs).toEqual([1, 2, 4, 8, 16]);
      expect(rateLimitWaitFloor(RATE_LIMIT_DEFAULTS, 7)).toBe(16);
      expect(rateLimitWaitFloor({ ...RATE_LIMIT_DEFAULTS, waitFloorSecs: [] }, 3)).toBe(0);
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(mockRateLimitResponse(0.05))
        .mockResolvedValueOnce(mockRateLimitResponse(0.05))
        .mockResolvedValueOnce(mockRateLimitResponse(6))
        .mockResolvedValueOnce(mockSuccessResponse(mockUser));
      vi.stubGlobal('fetch', mockFetch);
      const onRateLimit = vi.fn();
      service.onRateLimit = onRateLimit;

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(true);
      expect(onRateLimit.mock.calls.map((c) => c[0])).toEqual([1, 2, 6]);
      expect(onRateLimit).toHaveBeenNthCalledWith(1, 1, expect.objectContaining({ consecutive: 1, floored: true }));
      expect(onRateLimit).toHaveBeenNthCalledWith(3, 6, expect.objectContaining({ consecutive: 3, floored: false }));
      expect(sleeps).toEqual(expect.arrayContaining([1000, 2000, 6000]));
    });

    it('a run of sub second 429s waits at least 15 s before the storm stop (#279)', async () => {
      const mockFetch = vi.fn().mockResolvedValue(mockRateLimitResponse(0.2));
      vi.stubGlobal('fetch', mockFetch);
      const onExceeded = vi.fn();
      service.onRateLimitExceeded = onExceeded;

      const result = await service.getUser(testAuth, testUserId);

      expect(result.rateLimited).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(RATE_LIMIT_DEFAULTS.maxConsecutive);
      expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(15000);
      expect(onExceeded).toHaveBeenCalledWith(expect.objectContaining({ consecutive: 5, retryAfter: 16 }));
    });

    it('makes an unrelated request wait out the shared cooldown, across instances', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(mockRateLimitResponse(4))
        .mockResolvedValueOnce(mockSuccessResponse(mockUser))
        .mockResolvedValueOnce(mockSuccessResponse(mockGuild));
      vi.stubGlobal('fetch', mockFetch);

      await service.getUser(testAuth, testUserId);
      // The instant sleep did not advance the clock, so the cooldown set
      // by the 429 is still active for the next request.
      const cooldownBefore = getRateLimitCooldownMs();
      expect(cooldownBefore).toBeGreaterThan(3000);
      sleeps = [];

      const other = new DiscordService();
      const result = await other.getUser(testAuth, testUserId);

      expect(result.success).toBe(true);
      expect(sleeps.length).toBe(1);
      expect(sleeps[0]).toBeGreaterThan(3000);
      expect(sleeps[0]).toBeLessThanOrEqual(4000);
    });

    it('does not wait when no cooldown is active', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess(mockUser));
      await service.getUser(testAuth, testUserId);
      expect(sleeps).toEqual([]);
    });
  });

  describe('Shared rate limit listener', () => {
    let sleeps: number[];
    let events: unknown[];
    beforeEach(() => {
      sleeps = [];
      events = [];
      setSleepImplementation(async (ms) => { sleeps.push(ms); });
      resetRateLimitState();
      setRateLimitListener((event) => events.push(event));
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      setSleepImplementation();
      resetRateLimitState();
      setRateLimitListener();
    });

    it('fires on a 429 from an instance with no hooks of its own', async () => {
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(mockRateLimitResponse(3))
        .mockResolvedValueOnce(mockSuccessResponse(mockUser)));

      await new DiscordService().getUser(testAuth, testUserId);

      expect(events).toEqual([
        { type: 'rateLimited', info: expect.objectContaining({ retryAfter: 3, consecutive: 1, capped: false }) },
      ]);
    });

    it('fires on a 429 that ends in the request being abandoned', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockRateLimitResponse(600)));

      await service.getUser(testAuth, testUserId);

      expect(events).toEqual([
        { type: 'rateLimited', info: expect.objectContaining({ capped: true }) },
      ]);
    });

    it('announces a long cooldown wait once per window', async () => {
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(mockRateLimitResponse(5))
        .mockResolvedValue(mockSuccessResponse(mockUser)));
      await service.getUser(testAuth, testUserId);
      events = [];

      // The instant sleep leaves the clock alone, so the window is still open.
      const other = new DiscordService();
      await Promise.all([other.getUser(testAuth, testUserId), other.getUser(testAuth, testUserId)]);
      await other.getUser(testAuth, testUserId);

      expect(events).toEqual([{ type: 'cooldownWait', waitMs: expect.any(Number) }]);
      expect((events[0] as { waitMs: number }).waitMs).toBeGreaterThan(RATE_LIMIT_WAIT_NOTICE_MS);
    });

    it('stays quiet for short cooldown waits', async () => {
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(mockRateLimitResponse(RATE_LIMIT_WAIT_NOTICE_MS / 1000 / 2))
        .mockResolvedValue(mockSuccessResponse(mockUser)));
      await service.getUser(testAuth, testUserId);
      events = [];

      await new DiscordService().getUser(testAuth, testUserId);

      expect(sleeps.length).toBeGreaterThan(1);
      expect(events).toEqual([]);
    });

    it('keeps going when the listener throws', async () => {
      setRateLimitListener(() => { throw new Error('boom'); });
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(mockRateLimitResponse(1))
        .mockResolvedValueOnce(mockSuccessResponse(mockUser)));

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(true);
    });
  });

  describe('Delay Management', () => {
    it('should apply search delay when configured', async () => {
      const settings: AppSettings = {
        searchDelay2: 0.1, // 100ms
        deleteDelay2: 0,
        delayModifier2: 0,
      } as AppSettings;
      const delayedService = new DiscordService(settings);
      const onDelay = vi.fn();
      delayedService.onDelay = onDelay;
      vi.stubGlobal('fetch', mockFetchSuccess(mockUser));

      const startTime = Date.now();
      await delayedService.getUser(testAuth, testUserId);
      const elapsed = Date.now() - startTime;

      expect(elapsed).toBeGreaterThanOrEqual(90); // 100ms - 10% margin
      expect(onDelay).toHaveBeenCalledWith(expect.any(Number), 'search');
    });

    it('should apply delete delay when configured', async () => {
      const settings: AppSettings = {
        searchDelay2: 0,
        deleteDelay2: 0.1, // 100ms
        delayModifier2: 0,
      } as AppSettings;
      const delayedService = new DiscordService(settings);
      const onDelay = vi.fn();
      delayedService.onDelay = onDelay;
      vi.stubGlobal('fetch', mockFetchSuccess(undefined));

      const startTime = Date.now();
      await delayedService.deleteMessage(testAuth, testMessageId, testChannelId);
      const elapsed = Date.now() - startTime;

      expect(elapsed).toBeGreaterThanOrEqual(90);
      expect(onDelay).toHaveBeenCalledWith(expect.any(Number), 'delete');
    });

    it('should apply random variance with delayModifier', async () => {
      const settings: AppSettings = {
        searchDelay2: 0.1,
        deleteDelay2: 0,
        delayModifier2: 0.05, // ±50ms variance
      } as AppSettings;
      const delayedService = new DiscordService(settings);
      vi.stubGlobal('fetch', mockFetchSuccess(mockUser));

      const delays: number[] = [];
      for (let i = 0; i < 5; i++) {
        const startTime = Date.now();
        await delayedService.getUser(testAuth, testUserId);
        delays.push(Date.now() - startTime);
      }

      // Check that delays vary (not all the same)
      const uniqueDelays = new Set(delays);
      expect(uniqueDelays.size).toBeGreaterThan(1);

      // Check all delays are within expected range (50ms to 150ms)
      delays.forEach(delay => {
        expect(delay).toBeGreaterThanOrEqual(40); // 50ms - margin
        expect(delay).toBeLessThanOrEqual(160); // 150ms + margin
      });
    });

    it('should not apply delay when delayType is "none"', async () => {
      const settings: AppSettings = {
        searchDelay2: 1,
        deleteDelay2: 1,
        delayModifier2: 0,
      } as AppSettings;
      const delayedService = new DiscordService(settings);
      vi.stubGlobal('fetch', mockFetchSuccess([mockGuild]));

      const startTime = Date.now();
      await delayedService.fetchGuilds(testAuth); // Uses delayType: "none"
      const elapsed = Date.now() - startTime;

      expect(elapsed).toBeLessThan(100); // Should be nearly instant
      expect(console.warn).not.toHaveBeenCalled();
    });

    it('should default autoDelay to true', () => {
      expect(new DiscordService().autoDelay).toBe(true);
      expect(new DiscordService(undefined, {}).autoDelay).toBe(true);
      expect(new DiscordService(undefined, { autoDelay: true }).autoDelay).toBe(true);
    });

    it('should skip the search delay when autoDelay is false (#241)', async () => {
      const settings: AppSettings = {
        searchDelay2: 1,
        deleteDelay2: 0,
        delayModifier2: 0,
      } as AppSettings;
      const rawService = new DiscordService(settings, { autoDelay: false });
      const onDelay = vi.fn();
      rawService.onDelay = onDelay;
      vi.stubGlobal('fetch', mockFetchSuccess(mockUser));

      const startTime = Date.now();
      await rawService.getUser(testAuth, testUserId); // Uses delayType: "search"
      const elapsed = Date.now() - startTime;

      expect(elapsed).toBeLessThan(100); // Should be nearly instant
      expect(onDelay).not.toHaveBeenCalled();
    });

    it('should skip the delete delay when autoDelay is false (#241)', async () => {
      const settings: AppSettings = {
        searchDelay2: 0,
        deleteDelay2: 1,
        delayModifier2: 0,
      } as AppSettings;
      const rawService = new DiscordService(settings, { autoDelay: false });
      const onDelay = vi.fn();
      rawService.onDelay = onDelay;
      vi.stubGlobal('fetch', mockFetchSuccess(undefined));

      const startTime = Date.now();
      await rawService.deleteMessage(testAuth, testMessageId, testChannelId);
      const elapsed = Date.now() - startTime;

      expect(elapsed).toBeLessThan(100); // Should be nearly instant
      expect(onDelay).not.toHaveBeenCalled();
    });

    it('should handle delay with minimum of 0 when modifier exceeds delay', async () => {
      const settings: AppSettings = {
        searchDelay2: 0.05, // 50ms
        deleteDelay2: 0,
        delayModifier2: 0.1, // 100ms modifier (larger than delay)
      } as AppSettings;
      const delayedService = new DiscordService(settings);
      vi.stubGlobal('fetch', mockFetchSuccess(mockUser));

      // Should not throw error, minimum should be clamped to 0
      await expect(delayedService.getUser(testAuth, testUserId)).resolves.toBeDefined();
    });
  });

  describe('User Operations', () => {
    it('should fetch user by ID', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess(mockUser));

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockUser);
    });

    it('should fetch current user data', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess(mockUser));

      const result = await service.fetchUserData(testAuth);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockUser);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        `${service.DISCORD_USERS_ENDPOINT}/@me`,
        expect.any(Object)
      );
    });

    it('should fetch guild member', async () => {
      const mockGuildMember = {
        user: mockUser,
        nick: 'TestNick',
        roles: ['role1', 'role2'],
        joined_at: '2023-01-01T00:00:00.000Z',
      };
      vi.stubGlobal('fetch', mockFetchSuccess(mockGuildMember));

      const result = await service.fetchGuildUser(testGuildId, testUserId, testAuth);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockGuildMember);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        `${service.DISCORD_GUILDS_ENDPOINT}/${testGuildId}/members/${testUserId}`,
        expect.any(Object)
      );
    });

    it('should fetch direct messages', async () => {
      const mockChannels = [mockTextChannel];
      vi.stubGlobal('fetch', mockFetchSuccess(mockChannels));

      const result = await service.fetchDirectMessages(testAuth);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockChannels);
    });

    it('should create DM with user', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess(mockTextChannel));

      const result = await service.createDm(testAuth, testUserId);

      expect(result.success).toBe(true);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        `${service.DISCORD_USERS_ENDPOINT}/@me/channels`,
        expect.objectContaining({
          body: JSON.stringify({ recipient_id: testUserId }),
        })
      );
    });

    it('should send friend request', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess({}));

      const props = { username: 'testuser', discriminator: '0001' };
      const result = await service.sendFriendRequest(testAuth, props);

      expect(result.success).toBe(true);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        `${service.DISCORD_USERS_ENDPOINT}/@me/relationships`,
        expect.objectContaining({
          body: JSON.stringify(props),
        })
      );
    });

    it('should delete friend request', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess(undefined));

      const result = await service.deleteFriendRequest(testAuth, testUserId);

      expect(result.success).toBe(true);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        `${service.DISCORD_USERS_ENDPOINT}/@me/relationships/${testUserId}`,
        expect.objectContaining({ method: 'DELETE' })
      );
    });

    it('should get relationships', async () => {
      const mockRelationships = [{ id: '1', type: 1 }, { id: '2', type: 2 }];
      vi.stubGlobal('fetch', mockFetchSuccess(mockRelationships));

      const result = await service.getRelationships(testAuth);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockRelationships);
    });
  });

  describe('Guild and Channel Operations', () => {
    it('should fetch guilds', async () => {
      const mockGuilds = [mockGuild];
      vi.stubGlobal('fetch', mockFetchSuccess(mockGuilds));

      const result = await service.fetchGuilds(testAuth);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockGuilds);
    });

    it('should fetch roles', async () => {
      const mockRoles = [mockRole];
      vi.stubGlobal('fetch', mockFetchSuccess(mockRoles));

      const result = await service.fetchRoles(testGuildId, testAuth);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockRoles);
    });

    it('should fetch channels', async () => {
      const mockChannels = [mockTextChannel];
      vi.stubGlobal('fetch', mockFetchSuccess(mockChannels));

      const result = await service.fetchChannels(testAuth, testGuildId);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockChannels);
    });

    it('should fetch guild emojis from the per-guild emojis endpoint', async () => {
      const mockEmojis = [
        { id: '424242', name: 'pepe', animated: false, available: true },
        { id: '434343', name: 'catjam', animated: true, available: true },
      ];
      vi.stubGlobal('fetch', mockFetchSuccess(mockEmojis));

      const result = await service.fetchGuildEmojis(testGuildId, testAuth);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockEmojis);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        `${service.DISCORD_GUILDS_ENDPOINT}/${testGuildId}/emojis`,
        expect.objectContaining({ method: 'GET' })
      );
    });

    it('should fetch single channel', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess(mockTextChannel));

      const result = await service.fetchChannel(testAuth, testChannelId);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockTextChannel);
    });

    it('should edit channel', async () => {
      const updateObj = { name: 'new-channel-name' };
      const updatedChannel = { ...mockTextChannel, name: 'new-channel-name' };
      vi.stubGlobal('fetch', mockFetchSuccess(updatedChannel));

      const result = await service.editChannel(testAuth, testChannelId, updateObj);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(updatedChannel);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        `${service.DISCORD_CHANNELS_ENDPOINT}/${testChannelId}`,
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify(updateObj),
        })
      );
    });
  });

  describe('Message Operations', () => {
    // postMessage covers the create-message endpoint added alongside
    // the discrub-web seed-messages dev tool. Plain content + reply
    // shape both exercised here so future reorganization of
    // MessageCreate doesn't silently drop the message_reference path.
    describe('postMessage', () => {
      it('POSTs to the channel messages endpoint with the body', async () => {
        const created = { id: 'm-new', channel_id: testChannelId, content: 'hi' };
        const mockFetch = mockFetchSuccess(created);
        vi.stubGlobal('fetch', mockFetch);

        const result = await service.postMessage(testAuth, testChannelId, { content: 'hi' });

        expect(result.success).toBe(true);
        expect(result.data).toEqual(created);
        expect(mockFetch).toHaveBeenCalledWith(
          `${service.DISCORD_CHANNELS_ENDPOINT}/${testChannelId}/messages`,
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ content: 'hi' }),
          })
        );
      });

      it('serializes message_reference for replies', async () => {
        const mockFetch = mockFetchSuccess({ id: 'r1', channel_id: testChannelId, content: 'reply' });
        vi.stubGlobal('fetch', mockFetch);

        await service.postMessage(testAuth, testChannelId, {
          content: 'reply',
          message_reference: {
            message_id: 'parent-id',
            channel_id: testChannelId,
            fail_if_not_exists: false,
          },
        });

        const body = JSON.parse(mockFetch.mock.calls[0][1].body);
        expect(body.message_reference.message_id).toBe('parent-id');
        expect(body.message_reference.fail_if_not_exists).toBe(false);
      });

      it('surfaces non-2xx with success: false and status', async () => {
        vi.stubGlobal('fetch', vi.fn(() =>
          Promise.resolve({
            ok: false,
            status: 403,
            json: async () => ({ message: 'Missing Permissions' }),
          } as unknown as Response)
        ));

        const result = await service.postMessage(testAuth, testChannelId, { content: 'no' });

        expect(result.success).toBe(false);
        expect(result.status).toBe(403);
      });
    });

    it('should fetch messages with default parameters', async () => {
      const mockMessages = createMockMessages(10);
      vi.stubGlobal('fetch', mockFetchSuccess(mockMessages));

      const result = await service.fetchMessageData(testAuth, '', testChannelId);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockMessages);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('limit=100'),
        expect.any(Object)
      );
    });

    it('should fetch messages before a message ID', async () => {
      const mockMessages = createMockMessages(10);
      vi.stubGlobal('fetch', mockFetchSuccess(mockMessages));

      await service.fetchMessageData(
        testAuth,
        testMessageId,
        testChannelId,
        QueryStringParam.BEFORE
      );

      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining(`before=${testMessageId}`),
        expect.any(Object)
      );
    });

    it('should fetch messages after a message ID', async () => {
      const mockMessages = createMockMessages(10);
      vi.stubGlobal('fetch', mockFetchSuccess(mockMessages));

      await service.fetchMessageData(
        testAuth,
        testMessageId,
        testChannelId,
        QueryStringParam.AFTER
      );

      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining(`after=${testMessageId}`),
        expect.any(Object)
      );
    });

    it('should fetch 50 messages when using AROUND parameter', async () => {
      const mockMessages = createMockMessages(50);
      vi.stubGlobal('fetch', mockFetchSuccess(mockMessages));

      await service.fetchMessageData(
        testAuth,
        testMessageId,
        testChannelId,
        QueryStringParam.AROUND
      );

      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('limit=50'),
        expect.any(Object)
      );
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining(`around=${testMessageId}`),
        expect.any(Object)
      );
    });

    it('should edit message', async () => {
      const updateProps = { content: 'Edited content' };
      const editedMessage = { ...mockMessage, content: 'Edited content' };
      vi.stubGlobal('fetch', mockFetchSuccess(editedMessage));

      const result = await service.editMessage(
        testAuth,
        testMessageId,
        updateProps,
        testChannelId
      );

      expect(result.success).toBe(true);
      expect(result.data).toEqual(editedMessage);
    });

    it('should delete message', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess(undefined));

      const result = await service.deleteMessage(testAuth, testMessageId, testChannelId);

      expect(result.success).toBe(true);
    });
  });

  describe('Search Query Construction', () => {
    const baseSearchCriteria: SearchCriteria = {
      userIds: [],
      searchAfterDate: null,
      searchBeforeDate: null,
      searchMessageContents: [],
      selectedHasTypes: [],
      isPinned: 'false',
      mentionIds: [],
      channelIds: [],
    };

    it('should construct search params with user IDs', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        userIds: ['user1', 'user2'],
      };

      const params = service._getSearchParams(testGuildId, testChannelId, searchCriteria);

      expect(params).toContain('author_id=user1');
      expect(params).toContain('author_id=user2');
    });

    it('should construct search params with date range', () => {
      const afterDate = new Date('2023-01-01');
      const beforeDate = new Date('2023-12-31');
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        searchAfterDate: afterDate,
        searchBeforeDate: beforeDate,
      };

      const params = service._getSearchParams(testGuildId, testChannelId, searchCriteria);

      expect(params).toContain('min_id=');
      expect(params).toContain('max_id=');
      expect(params).not.toContain('null');
    });

    it('should construct search params with message content', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        searchMessageContents: ['test query'],
      };

      const params = service._getSearchParams(testGuildId, testChannelId, searchCriteria);

      expect(params).toContain('content=test+query');
    });

    it('should construct attachment_extension params, normalized and repeatable (GH #13)', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        attachmentExtensions: ['png', ' .PDF ', '', '.'],
      };

      const params = service._getSearchParams(testGuildId, testChannelId, searchCriteria);

      expect(params).toContain('attachment_extension=png');
      expect(params).toContain('attachment_extension=pdf');
      expect(params.match(/attachment_extension=/g)).toHaveLength(2);
    });

    it('should construct an exact attachment_filename param and skip blanks', () => {
      const withName = service._getSearchParams(testGuildId, testChannelId, {
        ...baseSearchCriteria,
        attachmentFilename: ' Report Q3.PDF ',
      });
      expect(withName).toContain('attachment_filename=Report+Q3.PDF');

      const blank = service._getSearchParams(testGuildId, testChannelId, {
        ...baseSearchCriteria,
        attachmentFilename: '   ',
      });
      expect(blank).not.toContain('attachment_filename');
    });

    it('should construct search params with mentions', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        mentionIds: ['mention1', 'mention2'],
      };

      const params = service._getSearchParams(testGuildId, testChannelId, searchCriteria);

      expect(params).toContain('mentions=mention1');
      expect(params).toContain('mentions=mention2');
    });

    it('should construct search params with channel IDs', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        channelIds: ['channel1', 'channel2'],
      };

      const params = service._getSearchParams(testGuildId, null, searchCriteria);

      expect(params).toContain('channel_id=channel1');
      expect(params).toContain('channel_id=channel2');
    });

    it('should construct search params with has types', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        selectedHasTypes: ['image', 'video'],
      };

      const params = service._getSearchParams(testGuildId, testChannelId, searchCriteria);

      expect(params).toContain('has=image');
      expect(params).toContain('has=video');
    });

    it('should construct search params with pinned filter', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        isPinned: 'true',
      };

      const params = service._getSearchParams(testGuildId, testChannelId, searchCriteria);

      expect(params).toContain('pinned=true');
    });

    it('should remove null values from search params', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        searchAfterDate: null,
        searchBeforeDate: null,
        searchMessageContents: [],
      };

      const params = service._getSearchParams(testGuildId, testChannelId, searchCriteria);

      expect(params).not.toContain('null');
      expect(params).not.toContain('min_id');
      expect(params).not.toContain('max_id');
      expect(params).not.toContain('content=');
    });

    it('should construct search path for guild search', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        userIds: ['user1'],
      };

      const path = service._getSearchPath(testGuildId, null, 0, searchCriteria);

      expect(path).toContain(service.DISCORD_GUILDS_ENDPOINT);
      expect(path).toContain(testGuildId);
      expect(path).toContain('/messages/search');
    });

    it('should construct search path for channel search', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        userIds: ['user1'],
      };

      const path = service._getSearchPath(null, testChannelId, 0, searchCriteria);

      expect(path).toContain(service.DISCORD_CHANNELS_ENDPOINT);
      expect(path).toContain(testChannelId);
      expect(path).toContain('/messages/search');
    });

    it('should include offset in search path', () => {
      const searchCriteria: SearchCriteria = baseSearchCriteria;
      const offset = 25;

      const path = service._getSearchPath(testGuildId, null, offset, searchCriteria);

      expect(path).toContain(`offset=${offset}`);
    });

    it('should not include offset when 0', () => {
      const searchCriteria: SearchCriteria = baseSearchCriteria;

      const path = service._getSearchPath(testGuildId, null, 0, searchCriteria);

      expect(path).not.toContain('offset=');
    });

    it('should handle DM search correctly', () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        userIds: ['user1'],
      };

      const params = service._getSearchParams(null, testChannelId, searchCriteria);

      // For DM search, channel_id should be "null" and then removed
      expect(params).not.toContain('channel_id');
    });

    it('should execute search message data request', async () => {
      const searchCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        userIds: ['user1'],
      };
      const mockSearchResult = {
        messages: [[mockMessage]],
        total_results: 1,
      };
      vi.stubGlobal('fetch', mockFetchSuccess(mockSearchResult));

      const result = await service.fetchSearchMessageData(
        testAuth,
        0,
        testChannelId,
        testGuildId,
        searchCriteria
      );

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockSearchResult);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('/messages/search'),
        expect.any(Object)
      );
    });
  });

  describe('fetchSearchMessageData multi-term OR (#244)', () => {
    const criteria = {
      userIds: [], mentionIds: [], selectedHasTypes: [], channelIds: [],
      searchMessageContents: ['alpha', 'beta'], searchAfterDate: null, searchBeforeDate: null, isPinned: 'null' as any,
    } as SearchCriteria;
    const page = (ids: string[], total: number) => ({
      ok: true, status: 200,
      json: async () => ({ messages: ids.map((id) => [{ ...mockMessage, id }]), total_results: total }),
    });

    it('requests each term at the same offset and returns one merged, deduped page with summed totals', async () => {
      const urls: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        urls.push(url);
        const term = new URL(url).searchParams.get('content');
        return term === 'alpha' ? page(['1', '2'], 2) : page(['2', '3'], 2);
      }));
      const res = await service.fetchSearchMessageData(testAuth, 25, testChannelId, testGuildId, criteria);
      expect(res.success).toBe(true);
      expect((res.data as any).messages.map((m: any) => m.id)).toEqual(['1', '2', '3']);
      expect((res.data as any).total_results).toBe(4);
      expect(urls.map((u) => new URL(u).searchParams.getAll('content'))).toEqual([['alpha'], ['beta']]);
      expect(urls.every((u) => u.includes('offset=25'))).toBe(true);
    });

    it('returns a failed or 202 response from any term unchanged so callers retry as before', async () => {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const term = new URL(url).searchParams.get('content');
        return term === 'alpha' ? page(['1'], 1) : { ok: false, status: 500, json: async () => ({}) };
      }));
      const res = await service.fetchSearchMessageData(testAuth, 0, testChannelId, testGuildId, criteria);
      expect(res.success).toBe(false);
      expect(res.status).toBe(500);
    });

    it('runs one request per has type and merges them, so Images + Forwards finds either (has-or)', async () => {
      const urls: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        urls.push(url);
        const has = new URL(url).searchParams.get('has');
        return has === 'image' ? page(['1', '2'], 2) : page(['2', '3'], 2);
      }));
      const res = await service.fetchSearchMessageData(testAuth, 0, testChannelId, testGuildId, {
        ...criteria, searchMessageContents: [], selectedHasTypes: ['image', 'snapshot'] as any,
      });
      expect(res.success).toBe(true);
      expect((res.data as any).messages.map((m: any) => m.id)).toEqual(['1', '2', '3']);
      expect(urls.map((u) => new URL(u).searchParams.getAll('has'))).toEqual([['image'], ['snapshot']]);
      expect(urls.every((u) => !new URL(u).searchParams.has('content'))).toBe(true);
    });

    it('pairs every term with every has type (has-or with #244)', () => {
      const variants = searchVariants({ ...criteria, searchMessageContents: ['alpha', ' ', 'beta'], selectedHasTypes: ['image', 'link'] as any });
      expect(variants.map((v) => [v.searchMessageContents, v.selectedHasTypes])).toEqual([
        [['alpha'], ['image']], [['alpha'], ['link']], [['beta'], ['image']], [['beta'], ['link']],
      ]);
      expect(searchVariants({ ...criteria, searchMessageContents: [], selectedHasTypes: [] })).toHaveLength(1);
      expect(searchVariants({ ...criteria, searchMessageContents: ['solo'], selectedHasTypes: ['poll'] as any })).toHaveLength(1);
    });

    it('sends has=snapshot for forwards, also for criteria saved with the old forward value', async () => {
      const urls: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string) => { urls.push(url); return page(['1'], 1); }));
      await service.fetchSearchMessageData(testAuth, 0, testChannelId, testGuildId, { ...criteria, searchMessageContents: [], selectedHasTypes: [HasType.FORWARD] });
      await service.fetchSearchMessageData(testAuth, 0, testChannelId, testGuildId, { ...criteria, searchMessageContents: [], selectedHasTypes: ['forward'] as any });
      expect(HasType.FORWARD).toBe('snapshot');
      expect(urls.map((u) => new URL(u).searchParams.getAll('has'))).toEqual([['snapshot'], ['snapshot']]);
    });

    it('is the plain single request for one term', async () => {
      const urls: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string) => { urls.push(url); return page(['1'], 1); }));
      await service.fetchSearchMessageData(testAuth, 0, testChannelId, testGuildId, { ...criteria, searchMessageContents: ['solo'] });
      expect(urls).toHaveLength(1);
      expect(new URL(urls[0]).searchParams.getAll('content')).toEqual(['solo']);
    });
  });

  describe('iterateSearchResults', () => {
    const baseSearchCriteria: SearchCriteria = {
      userIds: [],
      mentionIds: [],
      selectedHasTypes: [],
      channelIds: [],
      searchMessageContents: [],
      searchAfterDate: null,
      searchBeforeDate: null,
      isPinned: 'null' as any,
    } as SearchCriteria;

    const makeMessage = (id: string, timestamp = '2025-01-01T00:00:00.000Z') => ({
      ...mockMessage,
      id,
      timestamp,
    });

    describe('multi-term OR (#244)', () => {
      /** Mock: one data page per term keyed by the `content=` param, then empties. */
      const stubPerTerm = (pagesByTerm: Record<string, { messages: any[]; total: number }>) => {
        const calls: string[] = [];
        const served = new Set<string>();
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
          calls.push(url);
          const term = decodeURIComponent(new URL(url).searchParams.get('content') ?? '');
          const entry = pagesByTerm[term];
          const first = !served.has(term);
          served.add(term);
          return {
            ok: true,
            status: 200,
            json: async () =>
              first && entry
                ? { messages: entry.messages.map((m) => [m]), total_results: entry.total }
                : { messages: [], total_results: entry?.total ?? 0 },
          };
        }));
        return calls;
      };

      const collect = async (criteria: SearchCriteria, hooks: Partial<Parameters<typeof service.iterateSearchResults>[0]> = {}) => {
        const pages: any[] = [];
        for await (const page of service.iterateSearchResults({
          token: testAuth,
          channelId: testChannelId,
          guildId: testGuildId,
          criteria,
          ...hooks,
        })) pages.push(page);
        return pages;
      };

      it('fetches the first page of EVERY term up front and yields them as one merged page', async () => {
        const calls = stubPerTerm({
          alpha: { messages: [makeMessage('1'), makeMessage('2')], total: 2 },
          beta: { messages: [makeMessage('3')], total: 1 },
        });
        const pages = await collect({ ...baseSearchCriteria, searchMessageContents: ['alpha', 'beta'] });
        // Callers that stop after the first page (the feed until Load All,
        // export/purge on an empty page) still see every term.
        expect(pages[0].messages.map((m: any) => m.id)).toEqual(['1', '2', '3']);
        expect(pages[0].totalResults).toBe(3);
        expect(pages[0].aggregatedCount).toBe(3);
        const contents = calls.map((u) => new URL(u).searchParams.getAll('content'));
        expect(contents.every((c) => c.length === 1)).toBe(true);
        expect(contents.slice(0, 2)).toEqual([['alpha'], ['beta']]);
        const ids = pages.flatMap((p) => p.messages.map((m: any) => m.id));
        expect(ids).toEqual(['1', '2', '3']);
        expect(pages.map((p) => p.pageIndex)).toEqual(pages.map((_, i) => i));
      });

      it('dedupes messages that match more than one term and keeps totalResults an upper bound that converges', async () => {
        stubPerTerm({
          alpha: { messages: [makeMessage('1'), makeMessage('2')], total: 2 },
          beta: { messages: [makeMessage('2'), makeMessage('3')], total: 2 },
        });
        const pages = await collect({ ...baseSearchCriteria, searchMessageContents: ['alpha', 'beta'] });
        expect(pages[0].messages.map((m: any) => m.id)).toEqual(['1', '2', '3']);
        // 2 + 2 reported, 1 duplicate seen → 3, and it stays 3 to the end.
        expect(pages[0].totalResults).toBe(3);
        const last = pages[pages.length - 1];
        expect(last.aggregatedCount).toBe(3);
        expect(last.totalResults).toBe(3);
      });

      it('runs the between-pages hook between the per-term fetches and honours a stop there', async () => {
        const calls = stubPerTerm({
          alpha: { messages: [makeMessage('1')], total: 1 },
          beta: { messages: [makeMessage('2')], total: 1 },
        });
        const pages = await collect(
          { ...baseSearchCriteria, searchMessageContents: ['alpha', 'beta'] },
          { onBetweenPages: () => true },
        );
        // Stopped at the first term switch: one request (alpha), nothing yielded.
        expect(calls).toHaveLength(1);
        expect(new URL(calls[0]).searchParams.get('content')).toBe('alpha');
        expect(pages).toEqual([]);
      });

      it('searches each has type on its own and merges the first pages, so Images + Forwards finds either (has-or)', async () => {
        const calls: string[] = [];
        const served = new Set<string>();
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
          calls.push(url);
          const has = new URL(url).searchParams.get('has') ?? '';
          const first = !served.has(has);
          served.add(has);
          const byHas: Record<string, any[]> = { image: [makeMessage('1'), makeMessage('2')], snapshot: [makeMessage('2'), makeMessage('3')] };
          return { ok: true, status: 200, json: async () => (first ? { messages: byHas[has].map((m) => [m]), total_results: 2 } : { messages: [], total_results: 2 }) };
        }));
        const pages = await collect({ ...baseSearchCriteria, selectedHasTypes: ['image', 'snapshot'] as any });
        expect(pages[0].messages.map((m: any) => m.id)).toEqual(['1', '2', '3']);
        expect(pages[0].totalResults).toBe(3);
        const hasParams = calls.map((u) => new URL(u).searchParams.getAll('has'));
        expect(hasParams.every((h) => h.length === 1)).toBe(true);
        expect(hasParams.slice(0, 2)).toEqual([['image'], ['snapshot']]);
      });

      it('treats a single term (or blank terms) as the plain single-term search', async () => {
        const calls = stubPerTerm({ solo: { messages: [makeMessage('9')], total: 1 } });
        const pages = await collect({ ...baseSearchCriteria, searchMessageContents: ['solo', '  '] });
        expect(pages.flatMap((p) => p.messages.map((m: any) => m.id))).toEqual(['9']);
        expect(new URL(calls[0]).searchParams.get('content')).toBe('solo');
      });
    });

    it('yields a partial first page and terminates after two consecutive empties', async () => {
      // Termination rule changed: per Discord's docs, "clients should not
      // rely on the length of the messages array to paginate." We now
      // terminate on two consecutive empty raw pages instead of `rawCount
      // < 25 == done`. So the mock must return the page once, then empty.
      const messages = [makeMessage('1'), makeMessage('2'), makeMessage('3')];
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount++;
        return {
          ok: true,
          status: 200,
          json: async () =>
            callCount === 1
              ? { messages: messages.map((m) => [m]), total_results: 3 }
              : { messages: [], total_results: 3 },
        };
      }));

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        pages.push(page);
      }

      // Three pages: the data page + two empty pages (terminator threshold).
      expect(pages).toHaveLength(3);
      expect(pages[0].messages.map((m: any) => m.id)).toEqual(['1', '2', '3']);
      expect(pages[0].totalResults).toBe(3);
      expect(pages[0].pageIndex).toBe(0);
      expect(pages[0].aggregatedCount).toBe(3);
      expect(pages[1].messages).toEqual([]);
      expect(pages[2].messages).toEqual([]);
    });

    it('surfaces doing_deep_historical_index as stillIndexing on the page (#216)', async () => {
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount++;
        return {
          ok: true,
          status: 200,
          json: async () =>
            callCount === 1
              ? { messages: [], total_results: 0, doing_deep_historical_index: true }
              : { messages: [], total_results: 0 },
        };
      }));

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        pages.push(page);
      }

      // Initial-empty fast path yields exactly one page — and it carries
      // the indexing flag so callers can explain the empty result.
      expect(pages).toHaveLength(1);
      expect(pages[0].stillIndexing).toBe(true);
      expect(pages[0].totalResults).toBe(0);
    });

    it('reports stillIndexing false on ordinary indexed responses (#216)', async () => {
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount++;
        return {
          ok: true,
          status: 200,
          json: async () =>
            callCount === 1
              ? { messages: [[makeMessage('1')]], total_results: 1, doing_deep_historical_index: false }
              : { messages: [], total_results: 1 },
        };
      }));

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        pages.push(page);
      }

      expect(pages[0].stillIndexing).toBe(false);
    });

    it('propagates thrown errors from failed fetches', async () => {
      vi.stubGlobal('fetch', mockFetchError(401));

      const run = async () => {
        for await (const _page of service.iterateSearchResults({
          token: testAuth,
          channelId: testChannelId,
          guildId: testGuildId,
          criteria: baseSearchCriteria,
        })) {
          // consume
        }
      };

      await expect(run()).rejects.toThrow(/Search request failed/);
    });

    it('stops early when shouldStop returns true before first request', async () => {
      const mockFetch = vi.fn();
      vi.stubGlobal('fetch', mockFetch);

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
        shouldStop: () => true,
      })) {
        pages.push(page);
      }

      expect(pages).toHaveLength(0);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('stops when onBetweenPages returns true', async () => {
      let fetchCallCount = 0;
      const mockFetch = vi.fn(async () => {
        fetchCallCount++;
        const msgs = Array.from({ length: 25 }, (_, i) =>
          makeMessage(`${fetchCallCount}-${i}`));
        return {
          ok: true,
          status: 200,
          json: async () => ({ messages: msgs.map((m) => [m]), total_results: 100 }),
        };
      });
      vi.stubGlobal('fetch', mockFetch);

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
        onBetweenPages: () => true, // stop after first page
      })) {
        pages.push(page);
      }

      expect(pages).toHaveLength(1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('yields empty first page when no results (so callers learn total=0)', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess({
        messages: [],
        total_results: 0,
      }));

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        pages.push(page);
      }

      expect(pages).toHaveLength(1);
      expect(pages[0].messages).toEqual([]);
      expect(pages[0].totalResults).toBe(0);
      expect(pages[0].aggregatedCount).toBe(0);
    });

    it('does NOT terminate on a single short page mid-walk (Discord docs: "do not rely on length")', async () => {
      // Discord may return fewer than 25 results due to index latency
      // even when more matches exist. The old `rawCount < 25 == done`
      // rule would terminate prematurely. The new rule requires two
      // consecutive empty pages.
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          // Short page (6 results), but more matches exist per total_results.
          const msgs = Array.from({ length: 6 }, (_, i) => makeMessage(String(i)));
          return {
            ok: true,
            status: 200,
            json: async () => ({ messages: msgs.map((m) => [m]), total_results: 100 }),
          };
        }
        if (callCount === 2) {
          // Subsequent page also has data — iterator must keep walking.
          const msgs = Array.from({ length: 7 }, (_, i) => makeMessage(`b${i}`));
          return {
            ok: true,
            status: 200,
            json: async () => ({ messages: msgs.map((m) => [m]), total_results: 100 }),
          };
        }
        // Eventually empty.
        return {
          ok: true,
          status: 200,
          json: async () => ({ messages: [], total_results: 100 }),
        };
      }));

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        pages.push(page);
      }

      // First two pages had data, then 2 consecutive empties to terminate.
      expect(pages.length).toBeGreaterThanOrEqual(4);
      expect(pages[0].messages).toHaveLength(6);
      expect(pages[1].messages).toHaveLength(7);
      // Did NOT terminate on the 6-result short page.
      expect(callCount).toBeGreaterThanOrEqual(3);
    });

    it('handles 202 Accepted by sleeping retry_after and refetching', async () => {
      // Discord returns 202 when the entity isn't yet indexed.
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          // 202 with retry_after: 0 → use short default delay.
          return {
            ok: true,
            status: 202,
            json: async () => ({ retry_after: 0 }),
          };
        }
        if (callCount === 2) {
          // Real response on retry.
          const msgs = Array.from({ length: 5 }, (_, i) => makeMessage(`r${i}`));
          return {
            ok: true,
            status: 200,
            json: async () => ({ messages: msgs.map((m) => [m]), total_results: 5 }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ messages: [], total_results: 5 }),
        };
      }));

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        pages.push(page);
      }

      // Iterator retried after 202; first yielded page is the real data.
      expect(callCount).toBeGreaterThanOrEqual(2);
      expect(pages[0].messages).toHaveLength(5);
    });

    it('terminates cleanly when cap-shift would drop max_id ≤ user-supplied min_id', async () => {
      // User specifies a lower bound (searchAfterDate). After page 1
      // yields messages at exactly the user's lower bound, the always-
      // cap-shift model would set searchBeforeDate=oldestSeen on page 2,
      // but the resulting snowflake equals userLowerBoundSnowflake. The
      // guard fires with `<=` and terminates BEFORE issuing the second
      // call — preventing a request against a collapsed window.
      const userLowerBound = new Date(Date.UTC(2025, 5, 1)); // June 1, 2025
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount++;
        // Page 1: 25 messages all timestamped at exactly the user's
        // lower bound. The cap-shift on page 2 would collapse the
        // window, so the guard terminates after page 1.
        if (callCount === 1) {
          const ts = userLowerBound.toISOString();
          const msgs = Array.from({ length: 25 }, (_, i) =>
            makeMessage(String(i), ts));
          return {
            ok: true,
            status: 200,
            json: async () => ({ messages: msgs.map((m) => [m]), total_results: 5100 }),
          };
        }
        // Should never reach here — cap-shift guard should have terminated.
        throw new Error('Iterator did not terminate after lower-bound guard');
      }));

      const userCriteria: SearchCriteria = {
        ...baseSearchCriteria,
        searchAfterDate: userLowerBound,
      };

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: userCriteria,
      })) {
        pages.push(page);
      }

      // Page 1 yielded; cap-shift guard fired on page 2 attempt → no call 2.
      expect(pages).toHaveLength(1);
      expect(callCount).toBe(1);
      expect(pages[0].messages).toHaveLength(25);
    });

    it('does not terminate when total_results=0 but messages are populated (test-mock edge)', async () => {
      // Initial-empty fast path requires BOTH total_results=0 AND
      // pageMessages.length=0 to terminate. Some test mocks omit
      // total_results (defaults to 0) while populating messages —
      // the iterator must continue in that case, not terminate.
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          // total_results omitted (→ 0) but messages populated.
          const msgs = Array.from({ length: 3 }, (_, i) => makeMessage(`m${i}`));
          return {
            ok: true,
            status: 200,
            json: async () => ({ messages: msgs.map((m) => [m]) }),
          };
        }
        // Subsequent calls return empty so the standard 2-consecutive-
        // empties terminator kicks in.
        return {
          ok: true,
          status: 200,
          json: async () => ({ messages: [] }),
        };
      }));

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        pages.push(page);
      }

      // First page yielded with 3 messages. Iterator did NOT terminate
      // on the initial-empty fast path despite total_results=0.
      expect(pages.length).toBeGreaterThanOrEqual(1);
      expect(pages[0].messages).toHaveLength(3);
      // Iterator continued past the data page to the empty terminator.
      expect(callCount).toBeGreaterThanOrEqual(3);
    });

    it('ends when a page moves the window nowhere, instead of re-yielding the boundary message forever (1.0.17)', async () => {
      // A server that treats max_id as inclusive answers the oldest
      // message again on every cap-shifted call. Page 1 yields three
      // messages; page 2 and every later call would carry only the
      // oldest one again. The iterator yields page 1, sees page 2 bring
      // nothing older, and stops after that second call.
      const stale = makeMessage('100', '2025-06-01T00:00:00.000Z');
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount++;
        const msgs = callCount === 1
          ? [makeMessage('300', '2025-06-03T00:00:00.000Z'), makeMessage('200', '2025-06-02T00:00:00.000Z'), stale]
          : [stale];
        return { ok: true, status: 200, json: async () => ({ messages: msgs.map((m) => [m]), total_results: 3 }) };
      }));

      const yielded: string[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        for (const m of page.messages) yielded.push(m.id);
      }

      expect(yielded).toEqual(['300', '200', '100']);
      expect(callCount).toBe(2);
    });

    it('consecutive-empty counter resets on a non-empty page (no premature termination)', async () => {
      // Sequence: empty → empty would terminate at threshold=2. But if
      // a non-empty page lands between them, the counter resets and the
      // iterator continues. Verify we get all data even when empties
      // are interleaved with progress.
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          const msgs = Array.from({ length: 25 }, (_, i) => makeMessage(`a${i}`));
          return {
            ok: true,
            status: 200,
            json: async () => ({ messages: msgs.map((m) => [m]), total_results: 100 }),
          };
        }
        if (callCount === 2) {
          // Empty page → consecutiveEmpty=1 (not terminator)
          return {
            ok: true,
            status: 200,
            json: async () => ({ messages: [], total_results: 100 }),
          };
        }
        if (callCount === 3) {
          // Non-empty page → counter MUST reset to 0
          const msgs = Array.from({ length: 5 }, (_, i) => makeMessage(`b${i}`));
          return {
            ok: true,
            status: 200,
            json: async () => ({ messages: msgs.map((m) => [m]), total_results: 100 }),
          };
        }
        if (callCount === 4) {
          // Empty again — consecutiveEmpty=1 (counter was reset by
          // call 3, so this is NOT the second consecutive empty)
          return {
            ok: true,
            status: 200,
            json: async () => ({ messages: [], total_results: 100 }),
          };
        }
        // call 5: empty → consecutiveEmpty=2 → terminate
        return {
          ok: true,
          status: 200,
          json: async () => ({ messages: [], total_results: 100 }),
        };
      }));

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        pages.push(page);
      }

      // Both data pages were yielded → the empty between them did NOT
      // prematurely terminate. Counter reset on the non-empty page,
      // then 2 consecutive empties at the end terminated.
      const dataPages = pages.filter((p) => p.messages.length > 0);
      expect(dataPages).toHaveLength(2);
      expect(dataPages[0].messages).toHaveLength(25);
      expect(dataPages[1].messages).toHaveLength(5);
    });

    it('always cap-shifts: page 2 onward carries max_id at the oldest yielded snowflake', async () => {
      // The simplification's core invariant: there is no offset-based
      // pagination. Every call after the first uses max_id derived
      // from the oldest-yielded timestamp so far. This test verifies
      // that contract by inspecting the URL sequence and confirming:
      //   - call 1: no max_id (initial criteria)
      //   - call 2+: max_id present, equals snowflake(oldest-seen-ts)
      //   - offset never appears (or is always 0)
      const olderTs = '2024-12-01T00:00:00.000Z';
      const newerTs = '2025-06-01T00:00:00.000Z';
      const calls: string[] = [];
      let callCount = 0;
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        calls.push(url);
        callCount++;
        if (callCount === 1) {
          // Page 1: 3 messages with mixed timestamps (oldest = olderTs).
          return { ok: true, status: 200, json: async () => ({
            messages: [
              [{ ...mockMessage, id: 'a', timestamp: newerTs }],
              [{ ...mockMessage, id: 'b', timestamp: olderTs }],
              [{ ...mockMessage, id: 'c', timestamp: newerTs }],
            ],
            total_results: 6,
          })};
        }
        if (callCount === 2) {
          // Page 2: more messages older than olderTs.
          return { ok: true, status: 200, json: async () => ({
            messages: [
              [{ ...mockMessage, id: 'd', timestamp: '2024-01-01T00:00:00.000Z' }],
            ],
            total_results: 4,
          })};
        }
        // Subsequent: empty. Triggers 2-empty terminator.
        return { ok: true, status: 200, json: async () => ({
          messages: [],
          total_results: 4,
        })};
      }));

      const pages: any[] = [];
      for await (const page of service.iterateSearchResults({
        token: testAuth,
        channelId: testChannelId,
        guildId: testGuildId,
        criteria: baseSearchCriteria,
      })) {
        pages.push(page);
      }

      // Call 1: no max_id (initial criteria has no searchBeforeDate).
      expect(calls[0]).not.toContain('max_id=');
      // Call 2: max_id present, equals snowflake(olderTs).
      const expectedMaxId2 = service.generateSnowflake(new Date(olderTs));
      expect(calls[1]).toContain(`max_id=${expectedMaxId2}`);
      // Call 3: max_id updated to the newest oldest-seen (page 2's older message).
      const expectedMaxId3 = service.generateSnowflake(new Date('2024-01-01T00:00:00.000Z'));
      expect(calls[2]).toContain(`max_id=${expectedMaxId3}`);
      // No call ever uses non-zero offset (the simplification removed it).
      for (const url of calls) {
        // offset=0 is acceptable (or absent); offset=N for N>0 must not appear.
        expect(url).not.toMatch(/offset=[1-9]/);
      }
      // Yielded all 4 messages across both data pages.
      const yielded = pages.flatMap((p) => p.messages.map((m: any) => m.id));
      expect(yielded.sort()).toEqual(['a', 'b', 'c', 'd']);
    });
  });

  describe('Snowflake Generation', () => {
    it('should generate snowflake from date', () => {
      const testDate = new Date('2023-06-15T12:00:00.000Z');
      const snowflake = service.generateSnowflake(testDate);

      expect(snowflake).toBeTruthy();
      expect(typeof snowflake).toBe('string');
      expect(snowflake.length).toBeGreaterThan(0);
    });

    it('should generate snowflake from current date when no date provided', () => {
      const snowflake = service.generateSnowflake();

      expect(snowflake).toBeTruthy();
      expect(typeof snowflake).toBe('string');
    });

    it('should generate different snowflakes for different dates', () => {
      const date1 = new Date('2023-01-01');
      const date2 = new Date('2023-12-31');

      const snowflake1 = service.generateSnowflake(date1);
      const snowflake2 = service.generateSnowflake(date2);

      expect(snowflake1).not.toBe(snowflake2);
    });

    it('should generate consistent snowflake for same date', () => {
      const testDate = new Date('2023-06-15T12:00:00.000Z');

      const snowflake1 = service.generateSnowflake(testDate);
      const snowflake2 = service.generateSnowflake(testDate);

      expect(snowflake1).toBe(snowflake2);
    });
  });

  describe('Thread Operations', () => {
    it('should fetch private threads', async () => {
      const mockThreadsResponse = {
        threads: [mockTextChannel],
        members: [],
        has_more: false,
      };
      vi.stubGlobal('fetch', mockFetchSuccess(mockThreadsResponse));

      const result = await service.fetchPrivateThreads(testAuth, testChannelId);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockThreadsResponse);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('/threads/archived/private'),
        expect.any(Object)
      );
    });

    it('should fetch public threads', async () => {
      const mockThreadsResponse = {
        threads: [mockTextChannel],
        members: [],
        has_more: false,
      };
      vi.stubGlobal('fetch', mockFetchSuccess(mockThreadsResponse));

      const result = await service.fetchPublicThreads(testAuth, testChannelId);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockThreadsResponse);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('/threads/archived/public'),
        expect.any(Object)
      );
    });

    it('should fetch public threads with before param', async () => {
      const mockThreadsResponse = {
        threads: [mockTextChannel],
        members: [],
        has_more: false,
      };
      vi.stubGlobal('fetch', mockFetchSuccess(mockThreadsResponse));

      const result = await service.fetchPublicThreads(testAuth, testChannelId, '2023-01-01T00:00:00.000000+00:00');

      expect(result.success).toBe(true);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('?before=2023-01-01T00:00:00.000000+00:00'),
        expect.any(Object)
      );
    });

    it('should fetch active guild threads', async () => {
      const mockThreadsResponse = {
        threads: [mockTextChannel],
        members: [],
        has_more: false,
      };
      vi.stubGlobal('fetch', mockFetchSuccess(mockThreadsResponse));

      const result = await service.fetchActiveGuildThreads(testAuth, testGuildId);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockThreadsResponse);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining(`/guilds/${testGuildId}/threads/active`),
        expect.any(Object)
      );
    });

    it('should fetch joined private archived threads', async () => {
      const mockThreadsResponse = {
        threads: [mockTextChannel],
        members: [],
        has_more: false,
      };
      vi.stubGlobal('fetch', mockFetchSuccess(mockThreadsResponse));

      const result = await service.fetchJoinedPrivateArchivedThreads(testAuth, testChannelId);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockThreadsResponse);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining(`/channels/${testChannelId}/users/@me/threads/archived/private`),
        expect.any(Object)
      );
    });

    it('should fetch joined private archived threads with before param', async () => {
      const mockThreadsResponse = {
        threads: [mockTextChannel],
        members: [],
        has_more: false,
      };
      vi.stubGlobal('fetch', mockFetchSuccess(mockThreadsResponse));

      const result = await service.fetchJoinedPrivateArchivedThreads(testAuth, testChannelId, '2023-01-01T00:00:00.000000+00:00');

      expect(result.success).toBe(true);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('?before=2023-01-01T00:00:00.000000+00:00'),
        expect.any(Object)
      );
    });
  });

  describe('Reaction Operations', () => {
    // addReaction PUTs to the @me reactions endpoint. Emoji must be
    // URL-encoded — verified explicitly here because forgetting the
    // encode silently corrupts unicode emojis (the request goes
    // through but reacts with a different character).
    describe('addReaction', () => {
      it('PUTs to the @me reactions endpoint', async () => {
        const mockFetch = mockFetchSuccess(undefined);
        vi.stubGlobal('fetch', mockFetch);

        await service.addReaction(testAuth, testChannelId, testMessageId, '👍');

        expect(mockFetch).toHaveBeenCalledWith(
          expect.stringContaining(`/messages/${testMessageId}/reactions/`),
          expect.objectContaining({ method: 'PUT' })
        );
        const calledUrl = mockFetch.mock.calls[0][0] as string;
        expect(calledUrl).toContain(encodeURIComponent('👍'));
        expect(calledUrl).toContain('@me');
      });
    });

    it('should get reactions for emoji', async () => {
      const mockUsers = [mockUser];
      vi.stubGlobal('fetch', mockFetchSuccess(mockUsers));

      const result = await service.getReactions(
        testAuth,
        testChannelId,
        testMessageId,
        '👍',
        ReactionType.NORMAL
      );

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockUsers);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('/reactions/👍'),
        expect.any(Object)
      );
    });

    it('should get reactions with pagination', async () => {
      const mockUsers = [mockUser];
      vi.stubGlobal('fetch', mockFetchSuccess(mockUsers));

      await service.getReactions(
        testAuth,
        testChannelId,
        testMessageId,
        '👍',
        ReactionType.NORMAL,
        'lastUserId'
      );

      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('after=lastUserId'),
        expect.any(Object)
      );
    });

    it('should delete reaction', async () => {
      vi.stubGlobal('fetch', mockFetchSuccess(undefined));

      const result = await service.deleteReaction(
        testAuth,
        testChannelId,
        testMessageId,
        '👍',
        testUserId
      );

      expect(result.success).toBe(true);
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining(`/reactions/👍/${testUserId}`),
        expect.objectContaining({ method: 'DELETE' })
      );
    });
  });

  describe('refreshAttachmentUrls', () => {
    const link = 'https://cdn.discordapp.com/attachments/1/2/a.png?ex=1&is=1&hm=old&';
    const answer = { refreshed_urls: [{ original: link, refreshed: link.replace('old', 'new') }] };

    it('posts the links and returns the fresh ones', async () => {
      global.fetch = vi.fn().mockResolvedValue(mockSuccessResponse(answer));
      const result = await service.refreshAttachmentUrls(testAuth, [link]);
      const [url, init] = vi.mocked(global.fetch).mock.calls[0];
      expect(String(url)).toMatch(/\/attachments\/refresh-urls$/);
      expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ attachment_urls: [link] }) });
      expect(result).toMatchObject({ success: true, data: answer });
    });

    it('reports a refusal instead of throwing', async () => {
      global.fetch = vi.fn().mockResolvedValue(mockErrorResponse(403, 'Forbidden'));
      expect((await service.refreshAttachmentUrls(testAuth, [link])).success).toBe(false);
    });
  });

  describe('File Download', () => {
    it('should download file from URL', async () => {
      const mockBlob = new Blob(['test data'], { type: 'image/png' });
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        blob: async () => mockBlob,
      });
      vi.stubGlobal('fetch', mockFetch);

      const result = await service.downloadFile('https://cdn.discord.com/test.png');

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockBlob);
    });

    it('should apply search delay to file download', async () => {
      const settings: AppSettings = {
        searchDelay2: 0.1,
        deleteDelay2: 0,
        delayModifier2: 0,
      } as AppSettings;
      const delayedService = new DiscordService(settings);
      const mockBlob = new Blob(['test data']);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        blob: async () => mockBlob,
      }));

      const startTime = Date.now();
      await delayedService.downloadFile('https://cdn.discord.com/test.png');
      const elapsed = Date.now() - startTime;

      expect(elapsed).toBeGreaterThanOrEqual(90);
    });
  });

  describe('Error Handling', () => {
    it('should handle network errors gracefully', async () => {
      const mockFetch = vi.fn().mockRejectedValue(new Error('Network error'));
      vi.stubGlobal('fetch', mockFetch);

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(false);
      expect(console.error).toHaveBeenCalledWith(
        'Request threw an exception',
        expect.any(Error)
      );
    });

    it('should handle non-200 non-429 errors with status code', async () => {
      vi.stubGlobal('fetch', mockFetchError(403, 'Forbidden'));

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(false);
      expect(result.status).toBe(403);
      expect(console.error).toHaveBeenCalledWith(
        'Request could not be completed',
        expect.any(Object)
      );
    });

    it('puts Discord\'s error code on a failed response', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        headers: new Headers(),
        json: async () => ({ message: 'Unknown Channel', code: 10003 }),
      } as Response));

      const result = await service.getUser(testAuth, testUserId);

      expect(result).toEqual({ success: false, status: 404, code: 10003 });
    });

    it('leaves the code off when the failed body is not JSON', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        headers: new Headers(),
        json: async () => { throw new SyntaxError('Unexpected token <'); },
      } as unknown as Response));

      const result = await service.getUser(testAuth, testUserId);

      expect(result).toEqual({ success: false, status: 502 });
    });

    it('should handle 401 unauthorized with status code', async () => {
      vi.stubGlobal('fetch', mockFetchError(401, 'Unauthorized'));

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(false);
      expect(result.status).toBe(401);
    });

    it('should handle 404 not found with status code', async () => {
      vi.stubGlobal('fetch', mockFetchError(404, 'Not Found'));

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(false);
      expect(result.status).toBe(404);
    });

    it('should handle 500 server error with status code', async () => {
      vi.stubGlobal('fetch', mockFetchError(500, 'Internal Server Error'));

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(false);
      expect(result.status).toBe(500);
    });

    it('should handle malformed JSON responses', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('Invalid JSON');
        },
      });
      vi.stubGlobal('fetch', mockFetch);

      const result = await service.getUser(testAuth, testUserId);

      expect(result.success).toBe(false);
    });
  });

  describe('Utility Methods', () => {
    it('should calculate random number within range', () => {
      const min = 5;
      const max = 10;
      const results: number[] = [];

      for (let i = 0; i < 100; i++) {
        const result = service.calculateRandomNumber(max, min);
        results.push(result);
        expect(result).toBeGreaterThanOrEqual(min);
        expect(result).toBeLessThanOrEqual(max);
      }

      // Verify randomness - should have variety
      const uniqueResults = new Set(results);
      expect(uniqueResults.size).toBeGreaterThan(50);
    });

    it('should calculate random number with default min of 0', () => {
      const max = 10;

      for (let i = 0; i < 50; i++) {
        const result = service.calculateRandomNumber(max);
        expect(result).toBeGreaterThanOrEqual(0);
        expect(result).toBeLessThanOrEqual(max);
      }
    });
  });
});
