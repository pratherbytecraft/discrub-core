/**
 * A request that gets no HTTP response is tried again after a wait, so a
 * short drop recovers and only a request that stays unanswered stops the
 * host. Media downloads are not retried, and a machine sleep resets the
 * count.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DiscordService,
  NETWORK_RETRY_DEFAULT_WAIT_SECS,
  SLEEP_GAP_MS,
  reportSleep,
  resetCallGate,
  resetNetworkRetry,
  resetRateLimitState,
  setCallGate,
  setNetworkRetry,
  setNetworkRetryListener,
  startSleepWatch,
  type NetworkRetryEvent,
} from './discord-service.ts';
import { mockErrorResponse, mockRateLimitResponse, mockSuccessResponse } from '../__tests__/test-fixtures.ts';

const thrown = () => Promise.reject(new TypeError('Failed to fetch'));

describe('Network retry', () => {
  let service: DiscordService;
  let events: NetworkRetryEvent[];
  let onStreak: ReturnType<typeof vi.fn>;
  let starts: number[];
  let t0: number;

  const stubFetch = (answers: Array<() => Promise<Response>>) => {
    let i = 0;
    const mock = vi.fn(async () => {
      starts.push(Date.now() - t0);
      const next = answers[Math.min(i, answers.length - 1)];
      i += 1;
      return next();
    });
    vi.stubGlobal('fetch', mock);
    return mock;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    resetRateLimitState();
    resetCallGate();
    setCallGate({ minGapMs: 0, jitterMs: 0 });
    resetNetworkRetry();
    events = [];
    starts = [];
    t0 = Date.now();
    setNetworkRetryListener((e) => events.push(e));
    service = new DiscordService(undefined, { autoDelay: false });
    onStreak = vi.fn();
    service.onNetworkFailureStreak = onStreak;
  });

  afterEach(() => {
    setNetworkRetryListener();
    resetNetworkRetry();
    setCallGate({ minGapMs: 0, jitterMs: 150 });
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('defaults to a 10 s wait, then a 30 s wait', () => {
    expect(NETWORK_RETRY_DEFAULT_WAIT_SECS).toEqual([10, 30]);
  });

  it('one lost answer: the same request goes again after 10 s and succeeds', async () => {
    const fetchMock = stubFetch([thrown, async () => mockSuccessResponse({ id: '1' })]);
    const call = service.getUser('t', '1');
    await vi.runAllTimersAsync();
    const result = await call;
    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(starts).toEqual([0, 10_000]);
    expect(events).toEqual([
      { type: 'retry', attempt: 1, waitSecs: 10 },
      { type: 'recovered', attempts: 2 },
    ]);
    expect(onStreak).not.toHaveBeenCalled();
  });

  it('two lost answers: 10 s, then 30 s, then success', async () => {
    stubFetch([thrown, thrown, async () => mockSuccessResponse({ id: '1' })]);
    const call = service.getUser('t', '1');
    await vi.runAllTimersAsync();
    expect((await call).success).toBe(true);
    expect(starts).toEqual([0, 10_000, 40_000]);
    expect(events.map((e) => e.type)).toEqual(['retry', 'retry', 'recovered']);
    expect(onStreak).not.toHaveBeenCalled();
  });

  it('three lost answers: the host is told once, 40 s after the first try', async () => {
    const fetchMock = stubFetch([thrown]);
    const call = service.getUser('t', '1');
    await vi.runAllTimersAsync();
    expect(await call).toEqual({ success: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(starts).toEqual([0, 10_000, 40_000]);
    expect(onStreak).toHaveBeenCalledTimes(1);
    expect(onStreak).toHaveBeenCalledWith(3);
  });

  it('any HTTP answer ends the retry, even a failing one', async () => {
    stubFetch([thrown, async () => mockErrorResponse(403)]);
    const call = service.getUser('t', '1');
    await vi.runAllTimersAsync();
    expect(await call).toMatchObject({ success: false, status: 403 });
    expect(onStreak).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['retry', 'recovered']);
  });

  it('a delete whose answer was lost and that had landed reads 404 on the retry', async () => {
    stubFetch([thrown, async () => mockErrorResponse(404)]);
    const call = service.deleteMessage('t', 'c1', 'm1');
    await vi.runAllTimersAsync();
    expect(await call).toMatchObject({ success: false, status: 404 });
    expect(onStreak).not.toHaveBeenCalled();
  });

  it('a 429 on the retry is waited out like any other', async () => {
    stubFetch([thrown, async () => mockRateLimitResponse(2), async () => mockSuccessResponse({ id: '1' })]);
    const call = service.getUser('t', '1');
    await vi.runAllTimersAsync();
    expect((await call).success).toBe(true);
    expect(starts[1]).toBe(10_000);
    expect(starts[2]).toBeGreaterThanOrEqual(12_000);
  });

  it('the retry takes its turn at the call gate', async () => {
    setCallGate({ minGapMs: 500, jitterMs: 0 });
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      starts.push(Date.now() - t0);
      n += 1;
      if (n === 1) throw new TypeError('Failed to fetch');
      return mockSuccessResponse({ id: String(url) });
    }));
    const first = service.getUser('t', '1');
    await vi.advanceTimersByTimeAsync(9_900);
    const second = service.getUser('t', '2');
    await vi.runAllTimersAsync();
    await Promise.all([first, second]);
    expect(starts.length).toBe(3);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(500);
  });

  it('a media download is not tried again', async () => {
    const fetchMock = stubFetch([thrown]);
    const call = service.downloadFile('https://cdn.discordapp.com/a.png');
    await vi.runAllTimersAsync();
    expect((await call).success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('three failed downloads in a row still tell the host, as before', async () => {
    stubFetch([thrown]);
    for (let i = 0; i < 3; i++) {
      const call = service.downloadFile('https://cdn.discordapp.com/a.png');
      await vi.runAllTimersAsync();
      await call;
    }
    expect(onStreak).toHaveBeenCalledTimes(1);
    expect(onStreak).toHaveBeenCalledWith(3);
  });

  it('shouldRetry false (offline) keeps the old behaviour: no wait, three requests to a report', async () => {
    setNetworkRetry({ shouldRetry: () => false });
    const fetchMock = stubFetch([thrown]);
    for (let i = 0; i < 2; i++) {
      const call = service.getUser('t', String(i));
      await vi.runAllTimersAsync();
      expect(await call).toEqual({ success: false });
    }
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(onStreak).not.toHaveBeenCalled();
    const call = service.getUser('t', '3');
    await vi.runAllTimersAsync();
    await call;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(onStreak).toHaveBeenCalledWith(3);
    expect(events).toEqual([]);
  });

  it('going offline during a wait ends the retry without a second wait', async () => {
    let online = true;
    setNetworkRetry({ shouldRetry: () => online });
    const fetchMock = stubFetch([thrown]);
    const call = service.getUser('t', '1');
    await vi.advanceTimersByTimeAsync(5_000);
    online = false;
    await vi.runAllTimersAsync();
    expect(await call).toEqual({ success: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(starts).toEqual([0, 10_000]);
  });

  it('gate abort (Stop) ends a wait within a tick and sends nothing more', async () => {
    let state: 'go' | 'hold' | 'abort' | 'skip' = 'go';
    setNetworkRetry({ gate: () => state });
    const fetchMock = stubFetch([thrown]);
    const call = service.getUser('t', '1');
    await vi.advanceTimersByTimeAsync(3_000);
    state = 'abort';
    await vi.advanceTimersByTimeAsync(300);
    expect(await call).toEqual({ success: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onStreak).not.toHaveBeenCalled();
    expect(Date.now() - t0).toBeLessThan(3_600);
  });

  it('gate hold (Pause) keeps the retry back until the host lets go', async () => {
    let state: 'go' | 'hold' | 'abort' | 'skip' = 'go';
    setNetworkRetry({ gate: () => state });
    const fetchMock = stubFetch([thrown, async () => mockSuccessResponse({ id: '1' })]);
    const call = service.getUser('t', '1');
    await vi.advanceTimersByTimeAsync(2_000);
    state = 'hold';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    state = 'go';
    await vi.runAllTimersAsync();
    expect((await call).success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A long hold is not a sleep.
    expect(events.some((e) => e.type === 'sleep')).toBe(false);
  });

  it('gate skip (Retry now) ends the wait and tries at once', async () => {
    let state: 'go' | 'hold' | 'abort' | 'skip' = 'go';
    setNetworkRetry({ gate: () => state });
    stubFetch([thrown, async () => mockSuccessResponse({ id: '1' })]);
    const call = service.getUser('t', '1');
    await vi.advanceTimersByTimeAsync(2_000);
    state = 'skip';
    await vi.advanceTimersByTimeAsync(300);
    expect((await call).success).toBe(true);
    expect(starts[1]).toBeLessThan(2_600);
  });

  it('a retried request that gives up says so', async () => {
    stubFetch([thrown]);
    const call = service.getUser('t', '1');
    await vi.runAllTimersAsync();
    await call;
    expect(events.map((e) => e.type)).toEqual(['retry', 'retry', 'failed']);
  });

  it('parallel requests each get all three tries before the host is told', async () => {
    const fetchMock = stubFetch([thrown]);
    const calls = [service.getUser('t', 'a'), service.getUser('t', 'b')];
    await vi.advanceTimersByTimeAsync(39_000);
    expect(onStreak).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await Promise.all(calls);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(onStreak).toHaveBeenCalledTimes(2);
    expect(onStreak).toHaveBeenLastCalledWith(3);
  });

  it('each instance keeps its own count', async () => {
    setNetworkRetry({ waitSecs: [] });
    const other = new DiscordService(undefined, { autoDelay: false });
    const otherStreak = vi.fn();
    other.onNetworkFailureStreak = otherStreak;
    stubFetch([thrown]);
    await service.getUser('t', '1');
    await service.getUser('t', '2');
    await other.getUser('t', '3');
    expect(onStreak).not.toHaveBeenCalled();
    expect(otherStreak).not.toHaveBeenCalled();
  });

  it('a sleep during the wait is reported once and the tries start over', async () => {
    const fetchMock = stubFetch([thrown, thrown, thrown, thrown, async () => mockSuccessResponse({ id: '1' })]);
    const call = service.getUser('t', '1');
    // Two tries have failed and the 30 s wait is running.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The machine sleeps for 42 minutes.
    vi.setSystemTime(Date.now() + 42 * 60_000);
    await vi.runAllTimersAsync();
    expect((await call).success).toBe(true);
    // Without the reset the third thrown fetch would have stopped the host.
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(onStreak).not.toHaveBeenCalled();
    const sleeps = events.filter((e) => e.type === 'sleep');
    expect(sleeps).toHaveLength(1);
    expect((sleeps[0] as { gapMs: number }).gapMs).toBeGreaterThanOrEqual(42 * 60_000);
  });

  it('reportSleep clears the count between requests', async () => {
    setNetworkRetry({ waitSecs: [] });
    stubFetch([thrown]);
    await service.getUser('t', '1');
    await service.getUser('t', '2');
    reportSleep(60 * 60_000);
    await service.getUser('t', '3');
    await service.getUser('t', '4');
    expect(onStreak).not.toHaveBeenCalled();
    await service.getUser('t', '5');
    expect(onStreak).toHaveBeenCalledWith(3);
  });

  it('a sleep reported from outside ends a wait that is running, with a fresh count', async () => {
    const fetchMock = stubFetch([thrown, thrown, () => mockSuccessResponse({ id: '1' })]);
    const call = service.getUser('t', '1');
    // Two tries have failed and the 30 s wait is running.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    reportSleep(42 * 60_000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((await call).success).toBe(true);
    expect(onStreak).not.toHaveBeenCalled();
    // The tries before the sleep do not count, so no `recovered` is sent.
    expect(events.map((e) => e.type)).toEqual(['retry', 'retry', 'sleep']);
  });

  describe('offline', () => {
    let gate: 'go' | 'hold' | 'abort' | 'skip' | 'offline';
    beforeEach(() => {
      gate = 'go';
      setNetworkRetry({ gate: () => gate, onlineSettleSecs: 3 });
    });

    it('a request that throws while the gate says offline waits, however long, then goes again', async () => {
      gate = 'offline';
      const fetchMock = stubFetch([thrown, () => mockSuccessResponse({ id: '1' })]);
      const call = service.getUser('t', '1');
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(events.map((e) => e.type)).toEqual(['offline']);
      gate = 'go';
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((await call).success).toBe(true);
      expect(events.map((e) => e.type)).toEqual(['offline', 'online']);
      expect(onStreak).not.toHaveBeenCalled();
    });

    it('going offline during a retry wait holds past the deadline and gives the request a fresh count', async () => {
      const fetchMock = stubFetch([thrown, thrown, thrown, thrown, () => mockSuccessResponse({ id: '1' })]);
      const call = service.getUser('t', '1');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      gate = 'offline';
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      gate = 'go';
      // Two more thrown tries after the outage would have been tries 3 and 4 without the reset.
      await vi.advanceTimersByTimeAsync(3000 + 10_000 + 30_000 + 1000);
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect((await call).success).toBe(true);
      expect(onStreak).not.toHaveBeenCalled();
      expect(events.map((e) => e.type)).toEqual(['retry', 'retry', 'offline', 'online', 'retry', 'retry', 'recovered']);
    });

    it('the third throw of a request waits too when the gate says offline by then', async () => {
      // The connection goes down as the third try is sent.
      const dropNow = () => {
        gate = 'offline';
        return thrown();
      };
      const fetchMock = stubFetch([thrown, thrown, dropNow, () => mockSuccessResponse({ id: '1' })]);
      const call = service.getUser('t', '1');
      await vi.advanceTimersByTimeAsync(41_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(onStreak).not.toHaveBeenCalled();
      gate = 'go';
      await vi.advanceTimersByTimeAsync(4000);
      expect((await call).success).toBe(true);
      expect(onStreak).not.toHaveBeenCalled();
      expect(events.map((e) => e.type)).toEqual(['retry', 'retry', 'offline', 'online']);
    });

    it('still no answer once online uses the usual three tries and then tells the host', async () => {
      gate = 'offline';
      const fetchMock = stubFetch([thrown]);
      const call = service.getUser('t', '1');
      await vi.advanceTimersByTimeAsync(60_000);
      gate = 'go';
      await vi.advanceTimersByTimeAsync(3000 + 10_000 + 30_000 + 1000);
      expect((await call).success).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(onStreak).toHaveBeenCalledTimes(1);
      expect(onStreak).toHaveBeenCalledWith(3);
    });

    it('abort during an offline wait gives up at once', async () => {
      gate = 'offline';
      const fetchMock = stubFetch([thrown]);
      const call = service.getUser('t', '1');
      await vi.advanceTimersByTimeAsync(30_000);
      gate = 'abort';
      await vi.advanceTimersByTimeAsync(500);
      expect((await call).success).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(events.map((e) => e.type)).toEqual(['offline', 'failed']);
      expect(onStreak).not.toHaveBeenCalled();
    });

    it('offline again during the settle time goes back to waiting', async () => {
      gate = 'offline';
      const fetchMock = stubFetch([thrown, () => mockSuccessResponse({ id: '1' })]);
      const call = service.getUser('t', '1');
      await vi.advanceTimersByTimeAsync(10_000);
      gate = 'go';
      await vi.advanceTimersByTimeAsync(1000);
      gate = 'offline';
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      gate = 'go';
      await vi.advanceTimersByTimeAsync(4000);
      expect((await call).success).toBe(true);
      expect(events.map((e) => e.type)).toEqual(['offline', 'online', 'offline', 'online']);
    });

    it('a sleep while offline does not end the wait', async () => {
      gate = 'offline';
      const fetchMock = stubFetch([thrown, () => mockSuccessResponse({ id: '1' })]);
      const call = service.getUser('t', '1');
      await vi.advanceTimersByTimeAsync(5000);
      vi.setSystemTime(Date.now() + 42 * 60_000);
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      gate = 'go';
      await vi.advanceTimersByTimeAsync(4000);
      expect((await call).success).toBe(true);
    });

    it('shouldRetry false keeps a request out of the offline wait', async () => {
      gate = 'offline';
      setNetworkRetry({ shouldRetry: () => false });
      const fetchMock = stubFetch([thrown]);
      expect((await service.getUser('t', '1')).success).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(events).toEqual([]);
    });

    it('a media download is not held', async () => {
      gate = 'offline';
      const fetchMock = stubFetch([thrown]);
      const result = await service.withRetry(() => fetch('https://cdn.example/a.png'), true);
      expect(result.success).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(events).toEqual([]);
    });

    it('with empty waits (tests) an offline gate still holds, and go releases it', async () => {
      setNetworkRetry({ waitSecs: [], onlineSettleSecs: 0 });
      gate = 'offline';
      const fetchMock = stubFetch([thrown, () => mockSuccessResponse({ id: '1' })]);
      const call = service.getUser('t', '1');
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      gate = 'go';
      await vi.advanceTimersByTimeAsync(500);
      expect((await call).success).toBe(true);
    });
  });

  it('two reports of the same sleep count once', () => {
    reportSleep(60_000 * 5);
    reportSleep(60_000 * 5);
    expect(events.filter((e) => e.type === 'sleep')).toHaveLength(1);
  });

  it('the sleep watch reports a clock jump and ignores a throttled tab', async () => {
    const stop = startSleepWatch(5000);
    // A hidden tab: one tick a minute.
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toEqual([]);
    vi.setSystemTime(Date.now() + SLEEP_GAP_MS + 60_000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(events.filter((e) => e.type === 'sleep')).toHaveLength(1);
    stop();
  });

  it('a listener that throws does not break the request', async () => {
    setNetworkRetryListener(() => { throw new Error('boom'); });
    stubFetch([thrown, async () => mockSuccessResponse({ id: '1' })]);
    const call = service.getUser('t', '1');
    await vi.runAllTimersAsync();
    expect((await call).success).toBe(true);
  });
});
