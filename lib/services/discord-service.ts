import { AppSettings } from "../types/discrub-types.ts";
import { SearchCriteria } from "../types/discrub-types.ts";
import { DiscordApiResponse } from "../types/discrub-types.ts";
import type {
  SearchIterationOptions,
  SearchIterationPage,
} from "../types/discrub/search-iteration.ts";
import {
  ArchivedThreadsResponse,
  ForumThreadSearchResponse,
  Channel,
  Emoji,
  Guild,
  GuildChannelModify,
  GuildMemberObject,
  Message,
  MessageCreate,
  MessageModify,
  RefreshedAttachmentUrlsResponse,
  Role,
  SearchMessageResult,
  ThreadModify,
  User,
} from "../types/discord-types.ts";
import { HasType, QueryStringParam, ReactionType } from "../enum/discord-enum.ts";
import { DiscrubSetting } from "../enum/discrub-enum.ts";
import { wait } from "../utils/common-utils.ts";
import { SettingsHelper } from "../utils/settings-utils.ts";
import { normalizeAttachmentExtension } from "../filtering/helpers.ts";

/**
 * Details about a 429 response, passed to `onRateLimit` and
 * `onRateLimitExceeded` (#254).
 */
export interface RateLimitInfo {
  /** Seconds Discord asked us to wait (after capping, if capped). */
  retryAfter: number;
  /** Discord's `global` flag / `X-RateLimit-Global` header. */
  global: boolean;
  /** `X-RateLimit-Scope` header when present (user | global | shared). */
  scope?: string;
  /** Where retryAfter came from: JSON body, Retry-After header, or the default. */
  source: "json" | "header" | "default";
  /** 429s seen back to back for this one request, including this one. */
  consecutive: number;
  /** True when retryAfter exceeded `maxWaitSecs` and the request was abandoned. */
  capped: boolean;
  /** True when the wait was raised to the floor for this consecutive 429 (#279). */
  floored?: boolean;
}

export interface RateLimitOptions {
  /** Longest single wait honored before giving up. Default 60 s. */
  maxWaitSecs?: number;
  /** Consecutive 429s on one request before giving up. Default 5. */
  maxConsecutive?: number;
  /** Wait used when a 429 carries neither a JSON retry_after nor a Retry-After header. Default 5 s. */
  defaultWaitSecs?: number;
  /**
   * Shortest wait for the n-th consecutive 429 on one request (index
   * consecutive - 1, the last entry repeats). Discord's own retry_after is
   * honored when it is longer. Default 1, 2, 4, 8, 16 s, so a run of sub
   * second 429s takes at least 15 s to reach `maxConsecutive` and only a
   * real storm stops the operation (#279). An empty list is no floor.
   */
  waitFloorSecs?: number[];
}

export const RATE_LIMIT_DEFAULTS: Required<RateLimitOptions> = {
  maxWaitSecs: 60,
  maxConsecutive: 5,
  defaultWaitSecs: 5,
  waitFloorSecs: [1, 2, 4, 8, 16],
};

/** The floor for the n-th consecutive 429 (1 based) under `options`, 0 without one. */
export const rateLimitWaitFloor = (options: Required<RateLimitOptions>, consecutive: number): number => {
  const floors = options.waitFloorSecs ?? [];
  if (floors.length === 0) return 0;
  return floors[Math.min(consecutive, floors.length) - 1] ?? 0;
};

/**
 * Consecutive requests that produced no HTTP response at all (the fetch
 * threw) before `onNetworkFailureStreak` fires. A block page without
 * CORS headers, a dropped connection and a captcha wall all look the
 * same from inside a browser: a thrown fetch. The host decides which it
 * is (it can see `navigator.onLine`); this only counts.
 */
export const NETWORK_FAILURE_STREAK_THRESHOLD = 3;

/**
 * How a request that got no HTTP response (the fetch threw) is tried
 * again. `waitSecs` is the wait before each further try of the same
 * request, so the default spreads three tries over 40 s and a short
 * drop recovers where it used to end the run. An empty list is no retry.
 * `shouldRetry` lets the host refuse (it returns false while the browser
 * says it is offline, where its own pause and Resume path applies).
 * `gate` is polled during a wait: `abort` gives up at once (the host
 * stopped the run), `hold` keeps waiting past the deadline (the host is
 * paused), `skip` ends the wait and tries now (the user asked to),
 * `offline` (the host knows the connection is down) waits for as long
 * as the gate says so, then tries again `onlineSettleSecs` later with a
 * fresh count. A request that throws while the gate says `offline` waits
 * the same way, however many tries it had used.
 * Media downloads are never retried.
 */
export type NetworkRetryGate = "go" | "hold" | "abort" | "skip" | "offline";

export interface NetworkRetryOptions {
  waitSecs?: number[];
  shouldRetry?: () => boolean;
  gate?: () => NetworkRetryGate;
  onlineSettleSecs?: number;
}

/** The wait between the gate leaving `offline` and the next try. */
export const NETWORK_RETRY_ONLINE_SETTLE_SECS = 3;

export const NETWORK_RETRY_DEFAULT_WAIT_SECS: readonly number[] = [10, 30];

/** A wall clock jump this long between two ticks means the machine slept. */
export const SLEEP_GAP_MS = 90_000;

const NETWORK_RETRY_TICK_SECS = 0.25;

const networkRetryState: {
  waitSecs: number[];
  shouldRetry?: () => boolean;
  gate?: () => NetworkRetryGate;
  onlineSettleSecs: number;
  /** Bumped when the machine slept; every instance then forgets its streak. */
  epoch: number;
  lastSleepReportMs: number;
} = {
  waitSecs: [...NETWORK_RETRY_DEFAULT_WAIT_SECS],
  onlineSettleSecs: NETWORK_RETRY_ONLINE_SETTLE_SECS,
  epoch: 0,
  lastSleepReportMs: 0,
};

/**
 * `retry` fires before each wait, `recovered` when a retried request got
 * an HTTP response, `failed` when a retried request gave up without one,
 * `sleep` when a clock jump was seen (once per jump), `offline` when a
 * request starts waiting for the connection and `online` when that wait
 * ends (each once per request; no `recovered` follows).
 */
export type NetworkRetryEvent =
  | { type: "retry"; attempt: number; waitSecs: number }
  | { type: "recovered"; attempts: number }
  | { type: "failed"; attempts: number }
  | { type: "sleep"; gapMs: number }
  | { type: "offline" }
  | { type: "online" };

let networkRetryListener: ((event: NetworkRetryEvent) => void) | undefined;

/** Set (or clear) the one module level listener for retry and sleep events. */
export const setNetworkRetryListener = (
  listener?: (event: NetworkRetryEvent) => void,
) => {
  networkRetryListener = listener;
};

const notifyNetworkRetryListener = (event: NetworkRetryEvent) => {
  try {
    networkRetryListener?.(event);
  } catch (e) {
    console.error("Network retry listener threw", e);
  }
};

/** Change the retry waits or hooks. Fields left out keep their value. */
export const setNetworkRetry = (options: NetworkRetryOptions) => {
  if (options.waitSecs !== undefined) networkRetryState.waitSecs = [...options.waitSecs];
  if ("shouldRetry" in options) networkRetryState.shouldRetry = options.shouldRetry;
  if ("gate" in options) networkRetryState.gate = options.gate;
  if (options.onlineSettleSecs !== undefined) networkRetryState.onlineSettleSecs = options.onlineSettleSecs;
};

/** Back to the default waits with no hooks, and forget the last sleep report. */
export const resetNetworkRetry = () => {
  networkRetryState.waitSecs = [...NETWORK_RETRY_DEFAULT_WAIT_SECS];
  networkRetryState.shouldRetry = undefined;
  networkRetryState.gate = undefined;
  networkRetryState.onlineSettleSecs = NETWORK_RETRY_ONLINE_SETTLE_SECS;
  networkRetryState.lastSleepReportMs = 0;
};

/**
 * The machine was asleep for `gapMs`. Every instance forgets its run of
 * failed requests, since the first requests after a wake often get no
 * answer. Reports within 10 s of the last one are the same sleep.
 */
export const reportSleep = (gapMs: number) => {
  const now = Date.now();
  if (now - networkRetryState.lastSleepReportMs < 10_000) return;
  networkRetryState.lastSleepReportMs = now;
  networkRetryState.epoch += 1;
  notifyNetworkRetryListener({ type: "sleep", gapMs });
};

/**
 * Watch the wall clock for a jump of `SLEEP_GAP_MS` or more between
 * ticks and report it with `reportSleep`. Returns a function that stops
 * the watch. A hidden tab's timers run at most once a minute, which
 * stays under the gap.
 */
export const startSleepWatch = (intervalMs = 5000): (() => void) => {
  let last = Date.now();
  const id = setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    last = now;
    if (gap >= SLEEP_GAP_MS) reportSleep(gap - intervalMs);
  }, intervalMs);
  return () => clearInterval(id);
};

/**
 * Wait `secs` before a retry. Resolves `retry` when the wait is over,
 * `abort` when the host's gate said so, `slept` when the clock jumped,
 * and `reset` when the gate said `offline` at any point: the wait then
 * lasted until the gate stopped saying so, plus the settle time, and the
 * tries before it do not count.
 */
const waitForNetworkRetry = async (
  secs: number,
): Promise<"retry" | "abort" | "slept" | "reset"> => {
  let deadline = Date.now() + secs * 1000;
  const epoch = networkRetryState.epoch;
  let last = Date.now();
  let offline = false;
  let wasOffline = false;
  for (;;) {
    const state = networkRetryState.gate?.() ?? "go";
    if (state === "abort") return "abort";
    const now = Date.now();
    const gap = now - last;
    const jumped = gap >= SLEEP_GAP_MS;
    last = now;
    if (jumped) reportSleep(gap);
    if (state === "offline") {
      // A sleep while offline changes nothing: the wait goes on.
      if (!offline) {
        offline = true;
        wasOffline = true;
        notifyNetworkRetryListener({ type: "offline" });
      }
      await wait(NETWORK_RETRY_TICK_SECS);
      continue;
    }
    if (offline) {
      offline = false;
      deadline = now + networkRetryState.onlineSettleSecs * 1000;
      notifyNetworkRetryListener({ type: "online" });
    }
    if (state === "skip") return wasOffline ? "reset" : "retry";
    if (!wasOffline) {
      if (jumped) return "slept";
      // A sleep reported from elsewhere (the sleep watch) ends the wait too.
      if (networkRetryState.epoch !== epoch) return "slept";
    }
    if (now >= deadline && state !== "hold") return wasOffline ? "reset" : "retry";
    const left = (deadline - now) / 1000;
    await wait(left > 0 ? Math.min(NETWORK_RETRY_TICK_SECS, left) : NETWORK_RETRY_TICK_SECS);
  }
};

/**
 * Cooldown shared by every DiscordService instance and every in-flight
 * request (#254). Any 429 extends it; every request waits it out before
 * firing, so parallel bursts (guild select) and separately constructed
 * adapters all back off together.
 */
const rateLimitState = { cooldownUntilMs: 0 };

/**
 * Something the shared rate limit did, passed to the listener set with
 * `setRateLimitListener`. `rateLimited` fires on every 429 from any
 * instance, including one that is about to be abandoned (`info.capped`
 * or `info.consecutive` at the limit). `cooldownWait` fires when a
 * request is about to wait out the shared cooldown for longer than
 * `RATE_LIMIT_WAIT_NOTICE_MS`, once per cooldown window, so a burst of
 * parallel requests waiting on the same window reports it once.
 */
export type RateLimitEvent =
  | { type: "rateLimited"; info: RateLimitInfo }
  | { type: "cooldownWait"; waitMs: number };

/** Shortest pre-request cooldown wait that fires a `cooldownWait` event. */
export const RATE_LIMIT_WAIT_NOTICE_MS = 2000;

let rateLimitListener: ((event: RateLimitEvent) => void) | undefined;
let announcedCooldownUntilMs = 0;

/**
 * Set (or clear, with no argument) the one module level listener for
 * rate limit activity across every DiscordService instance. Hosts use it
 * to say they are waiting on Discord, even when the request came from an
 * instance they did not attach per-instance hooks to.
 */
export const setRateLimitListener = (
  listener?: (event: RateLimitEvent) => void,
) => {
  rateLimitListener = listener;
};

const notifyRateLimitListener = (event: RateLimitEvent) => {
  try {
    rateLimitListener?.(event);
  } catch (e) {
    console.error("Rate limit listener threw", e);
  }
};

/**
 * One gate for every API call, shared by every DiscordService instance
 * like the cooldown above. Each call takes the next free start time, at
 * least `minGapMs` after the one before it plus up to `jitterMs` of
 * random, so two loops running side by side (a Purge and the open feed,
 * an export and a member lookup) cannot send calls back to back. A loop
 * that already waits longer than the gap between its calls never feels
 * it. Media downloads go to the CDN and are not held.
 */
const callGate = { nextStartMs: 0, lastStartMs: 0, minGapMs: 500, jitterMs: 150 };

/** Change the gap between API calls. `minGapMs` of 0 turns the gate off (tests). */
export const setCallGate = (options: { minGapMs?: number; jitterMs?: number }) => {
  if (options.minGapMs !== undefined) callGate.minGapMs = Math.max(0, options.minGapMs);
  if (options.jitterMs !== undefined) callGate.jitterMs = Math.max(0, options.jitterMs);
  callGate.nextStartMs = 0;
  callGate.lastStartMs = 0;
};

/** Test hook: forget the last call's start time. */
export const resetCallGate = () => {
  callGate.nextStartMs = 0;
  callGate.lastStartMs = 0;
};

/**
 * Take the next start time and wait for it. The slot is taken before the
 * wait, so callers that arrive together leave in the order they came.
 * Answers whether it had to wait.
 */
const takeCallSlot = async (): Promise<boolean> => {
  if (callGate.minGapMs <= 0) return false;
  let waited = false;
  const now = Date.now();
  const start = Math.max(now, callGate.nextStartMs);
  callGate.nextStartMs = start + callGate.minGapMs + Math.random() * callGate.jitterMs;
  if (start > now) {
    await wait((start - now) / 1000);
    waited = true;
  }
  // A caller ahead can wake late (a busy page delays its timer) and so
  // start late. The gap is kept from when it really started, not from
  // when it was due.
  for (;;) {
    const since = Date.now() - callGate.lastStartMs;
    if (since >= callGate.minGapMs) break;
    await wait((callGate.minGapMs - since) / 1000);
    waited = true;
  }
  callGate.lastStartMs = Date.now();
  return waited;
};

/** Test hook: forget any shared cooldown. */
export const resetRateLimitState = () => {
  rateLimitState.cooldownUntilMs = 0;
  announcedCooldownUntilMs = 0;
};

/** Milliseconds until the shared cooldown lifts (0 when clear). */
export const getRateLimitCooldownMs = () =>
  Math.max(0, rateLimitState.cooldownUntilMs - Date.now());

const parseRateLimit = async (
  response: Response,
  defaultWaitSecs: number,
): Promise<{ retryAfter: number; global: boolean; scope?: string; source: RateLimitInfo["source"] }> => {
  const headers = response.headers;
  const headerGlobal = headers?.get?.("x-ratelimit-global") === "true";
  const scope = headers?.get?.("x-ratelimit-scope") ?? undefined;
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  try {
    const json = JSON.parse(text) as { retry_after?: unknown; global?: unknown };
    const retryAfter = Number(json.retry_after);
    if (Number.isFinite(retryAfter) && retryAfter >= 0) {
      return { retryAfter, global: json.global === true || headerGlobal, scope, source: "json" };
    }
  } catch {
    // Not JSON (Cloudflare block page and friends) — fall through.
  }
  const headerValue = headers?.get?.("retry-after");
  const header = headerValue == null ? NaN : Number(headerValue);
  if (Number.isFinite(header) && header >= 0) {
    return { retryAfter: header, global: headerGlobal, scope, source: "header" };
  }
  return { retryAfter: defaultWaitSecs, global: headerGlobal, scope, source: "default" };
};

/**
 * Discord's JSON error code from a failed response body
 * (`{ "code": 10003, "message": "Unknown Channel" }`), or undefined when
 * the body is not JSON or carries no numeric code.
 */
const parseErrorCode = async (response: Response): Promise<number | undefined> => {
  try {
    const json = (await response.json()) as { code?: unknown };
    return typeof json?.code === "number" ? json.code : undefined;
  } catch {
    return undefined;
  }
};

interface DiscordServiceOptions {
  /** Tuning for 429 handling (#254). Unset fields use RATE_LIMIT_DEFAULTS. */
  rateLimit?: RateLimitOptions;
  /**
   * When false, the service never sleeps before a request — the
   * search/delete delay settings are ignored and pacing is entirely
   * the caller's responsibility (#241: consumers whose loops already
   * sleep between calls were paying every delay twice). Defaults to
   * true, which preserves the self-pacing behavior relied on by the
   * enrichment services and other adapter-driven flows that have no
   * pacing of their own.
   */
  autoDelay?: boolean;
}

/** Links sent in one refreshAttachmentUrls call, at most. */
export const ATTACHMENT_REFRESH_LIMIT = 50;

/**
 * The searches one criteria set stands for. Discord's `content` param
 * takes one term (#244) and several `has` values must all be on the same
 * message (has-or), so each term is paired with each has type and every
 * pair is searched on its own; the caller merges them. One entry when
 * there is nothing to split. Blank terms are dropped.
 */
/** The has value Discrub sent for forwards before 1.0.16; Discord never accepted it. */
export const LEGACY_FORWARD_HAS_VALUE = "forward";

export const searchVariants = (criteria: SearchCriteria): SearchCriteria[] => {
  const terms = (criteria.searchMessageContents ?? []).filter((t) => t.trim().length > 0);
  const hasTypes = criteria.selectedHasTypes ?? [];
  const termList: Array<string | undefined> = terms.length > 0 ? terms : [undefined];
  const hasList: Array<HasType | undefined> = hasTypes.length > 0 ? hasTypes : [undefined];
  const variants: SearchCriteria[] = [];
  for (const term of termList) {
    for (const has of hasList) {
      variants.push({
        ...criteria,
        searchMessageContents: term === undefined ? [] : [term],
        selectedHasTypes: has === undefined ? [] : [has],
      });
    }
  }
  return variants;
};

class DiscordService {
  searchDelaySecs = 0;
  deleteDelaySecs = 0;
  delayModifierSecs = 0;
  autoDelay = true;
  rateLimit: Required<RateLimitOptions> = { ...RATE_LIMIT_DEFAULTS };
  /** Fires before each 429 wait. The second argument is new in 1.0.11 (#254). */
  onRateLimit?: (retryAfter: number, info: RateLimitInfo) => void;
  /**
   * Fires when a request is abandoned because Discord kept rate limiting
   * it (#254). The response the caller gets carries status 429 and
   * `rateLimited: true`. Hosts should stop the running operation.
   */
  onRateLimitExceeded?: (info: RateLimitInfo) => void;
  /**
   * Fires on every thrown fetch once `NETWORK_FAILURE_STREAK_THRESHOLD`
   * requests in a row have failed without an HTTP response. Any request
   * that gets a response, success or not, resets the streak. A host that
   * is online when this fires is being refused, not disconnected, and
   * should stop the running operation instead of retrying.
   */
  onNetworkFailureStreak?: (consecutive: number) => void;
  private consecutiveNetworkFailures = 0;
  private networkEpoch = networkRetryState.epoch;
  /** After a sleep was reported, forget the run of failed requests. True when it did. */
  private syncNetworkEpoch(): boolean {
    if (this.networkEpoch === networkRetryState.epoch) return false;
    this.networkEpoch = networkRetryState.epoch;
    this.consecutiveNetworkFailures = 0;
    return true;
  }
  onDelay?: (delaySecs: number, delayType: 'search' | 'delete') => void;
  DISCORD_API_URL = "https://discord.com/api/v10";
  DISCORD_USERS_ENDPOINT = `${this.DISCORD_API_URL}/users`;
  DISCORD_GUILDS_ENDPOINT = `${this.DISCORD_API_URL}/guilds`;
  DISCORD_CHANNELS_ENDPOINT = `${this.DISCORD_API_URL}/channels`;

  constructor(settings?: AppSettings, options?: DiscordServiceOptions) {
    if (settings) {
      this.searchDelaySecs = SettingsHelper.getNumber(settings, DiscrubSetting.SEARCH_DELAY, 0);
      this.deleteDelaySecs = SettingsHelper.getNumber(settings, DiscrubSetting.DELETE_DELAY, 0);
      this.delayModifierSecs = SettingsHelper.getNumber(settings, DiscrubSetting.DELAY_MODIFIER, 0);
    }
    this.autoDelay = options?.autoDelay ?? true;
    this.rateLimit = { ...RATE_LIMIT_DEFAULTS, ...(options?.rateLimit ?? {}) };
  }

  generateSnowflake = (date: Date = new Date()): string =>
    ((BigInt(date.valueOf()) - BigInt(1420070400000)) << BigInt(22)).toString();

  calculateRandomNumber = (max: number, min: number = 0) =>
    Math.random() * (max - min) + min;

  private getHeaders(authorization: string): HeadersInit {
    return {
      "Content-Type": "application/json",
      authorization,
    };
  }

  private async withDelay<T>(
    func: () => Promise<DiscordApiResponse<T>>,
    delayType: "search" | "delete" | "none",
  ): Promise<DiscordApiResponse<T>> {
    if (delayType === "none" || !this.autoDelay) {
      return func();
    }

    const delaySecs =
      delayType === "search" ? this.searchDelaySecs : this.deleteDelaySecs;

    if (delaySecs > 0) {
      const min = Math.max(delaySecs - this.delayModifierSecs, 0);
      const max = delaySecs + this.delayModifierSecs;
      const delay = this.calculateRandomNumber(max, min);
      if (this.onDelay) {
        this.onDelay(delay, delayType);
      }
      await wait(delay);
    }

    return func();
  }

  withRetry = async <T = void>(
    promise: () => Promise<Response>,
    isBlob: boolean = false,
  ): Promise<DiscordApiResponse<T>> => {
    let apiResponse: DiscordApiResponse<T> = { success: false };
    let consecutive429 = 0;
    // The window this request's own last 429 set. Its retry already
    // waited that out (and said so through onRateLimit), so it is not
    // announced again as a cooldown wait.
    let ownCooldownUntilMs = 0;
    // Tries of this request that got no HTTP response and were followed by a wait.
    let networkRetries = 0;
    try {
      let requestComplete = false;
      while (!requestComplete) {
        // Shared cooldown (#254): if any request recently drew a 429,
        // wait it out before adding to the pile.
        const cooldownMs = getRateLimitCooldownMs();
        if (cooldownMs > 0) {
          if (
            cooldownMs > RATE_LIMIT_WAIT_NOTICE_MS &&
            rateLimitState.cooldownUntilMs !== ownCooldownUntilMs &&
            announcedCooldownUntilMs !== rateLimitState.cooldownUntilMs
          ) {
            announcedCooldownUntilMs = rateLimitState.cooldownUntilMs;
            notifyRateLimitListener({ type: "cooldownWait", waitMs: cooldownMs });
          }
          await wait(cooldownMs / 1000);
        }

        // Every API call waits its turn at the gate. A retry after a 429
        // takes a new turn once its cooldown is over.
        if (!isBlob) {
          // A 429 that landed while this call waited its turn: go back and
          // wait that out too, so nothing fires into the cooldown.
          if ((await takeCallSlot()) && getRateLimitCooldownMs() > 0) continue;
        }

        let response: Response;
        try {
          response = await promise();
        } catch (e) {
          console.error("Request threw an exception", e);
          this.syncNetworkEpoch();
          this.consecutiveNetworkFailures += 1;
          const allowed =
            !isBlob &&
            (networkRetryState.shouldRetry ? networkRetryState.shouldRetry() : true);
          // The host knows the connection is down: wait for it instead of
          // spending a try, however many this request has used.
          if (allowed && networkRetryState.gate?.() === "offline") {
            const outcome = await waitForNetworkRetry(0);
            if (outcome === "abort") {
              notifyNetworkRetryListener({ type: "failed", attempts: networkRetries + 1 });
              return apiResponse;
            }
            this.syncNetworkEpoch();
            networkRetries = 0;
            this.consecutiveNetworkFailures = 0;
            continue;
          }
          const waitSecs = networkRetryState.waitSecs[networkRetries];
          const canRetry = allowed && waitSecs !== undefined;
          if (!canRetry || waitSecs === undefined) {
            // This request used up its own tries, or requests that are not
            // retried have failed this many times in a row. Parallel
            // requests each get their full set of tries before the host
            // is told.
            if (networkRetries > 0) {
              notifyNetworkRetryListener({ type: "failed", attempts: networkRetries + 1 });
              this.onNetworkFailureStreak?.(networkRetries + 1);
            } else if (this.consecutiveNetworkFailures >= NETWORK_FAILURE_STREAK_THRESHOLD) {
              this.onNetworkFailureStreak?.(this.consecutiveNetworkFailures);
            }
            return apiResponse;
          }
          networkRetries += 1;
          notifyNetworkRetryListener({ type: "retry", attempt: networkRetries, waitSecs });
          const outcome = await waitForNetworkRetry(waitSecs);
          if (outcome === "abort") {
            notifyNetworkRetryListener({ type: "failed", attempts: networkRetries });
            return apiResponse;
          }
          // A sleep during the wait: the tries so far do not count.
          if (this.syncNetworkEpoch()) networkRetries = 0;
          // The connection was down for part of the wait: same.
          if (outcome === "reset") {
            networkRetries = 0;
            this.consecutiveNetworkFailures = 0;
          }
          continue;
        }
        // Discord answered; whatever it said, the network is not the problem.
        this.consecutiveNetworkFailures = 0;
        if (networkRetries > 0) {
          notifyNetworkRetryListener({ type: "recovered", attempts: networkRetries + 1 });
          networkRetries = 0;
        }
        const { status, ok } = response;
        if (ok) {
          // Request was successful
          requestComplete = true;
          if (status === 200) {
            // Successful request has data
            const data: T = isBlob
              ? await response.blob()
              : await response.json();
            apiResponse = { success: true, status, data: data };
          } else {
            // Successful request does not have data
            apiResponse = { success: true, status };
          }
        } else if (status === 429) {
          consecutive429 += 1;
          const parsed = await parseRateLimit(response, this.rateLimit.defaultWaitSecs);
          const capped = parsed.retryAfter > this.rateLimit.maxWaitSecs;
          const exhausted = consecutive429 >= this.rateLimit.maxConsecutive;
          // #279: a 429 that asks for less than the floor for this many in
          // a row waits the floor instead, so sub second 429s back off.
          const floor = rateLimitWaitFloor(this.rateLimit, consecutive429);
          const floored = !capped && parsed.retryAfter < floor;
          const info: RateLimitInfo = {
            retryAfter: capped ? this.rateLimit.maxWaitSecs : floored ? floor : parsed.retryAfter,
            global: parsed.global,
            scope: parsed.scope,
            source: parsed.source,
            consecutive: consecutive429,
            capped,
            floored,
          };
          // Every 429 extends the shared cooldown so nothing else fires
          // into the same window.
          rateLimitState.cooldownUntilMs = Math.max(
            rateLimitState.cooldownUntilMs,
            Date.now() + info.retryAfter * 1000,
          );
          ownCooldownUntilMs = rateLimitState.cooldownUntilMs;
          notifyRateLimitListener({ type: "rateLimited", info });
          if (capped || exhausted) {
            // Give up with a real status so callers can stop the
            // operation instead of reading this as a network blip.
            requestComplete = true;
            apiResponse = {
              success: false,
              status: 429,
              rateLimited: true,
              retryAfter: parsed.retryAfter,
            };
            this.onRateLimitExceeded?.(info);
            console.error("Request abandoned after repeated rate limiting", info);
          } else {
            this.onRateLimit?.(info.retryAfter, info);
            await wait(info.retryAfter);
          }
        } else {
          // Request failed — preserve status for caller to distinguish error types
          requestComplete = true;
          apiResponse = { success: false, status };
          const code = await parseErrorCode(response);
          if (code !== undefined) apiResponse.code = code;
          console.error("Request could not be completed", response);
        }
      }
      return apiResponse;
    } catch (e) {
      // A response whose body could not be read. Counted, never retried.
      console.error("Request threw an exception", e);
      this.syncNetworkEpoch();
      this.consecutiveNetworkFailures += 1;
      if (this.consecutiveNetworkFailures >= NETWORK_FAILURE_STREAK_THRESHOLD) {
        this.onNetworkFailureStreak?.(this.consecutiveNetworkFailures);
      }
      return apiResponse;
    }
  };

  private async get<T>(
    url: string,
    authorization: string,
    delayType: "search" | "delete" | "none" = "none",
  ): Promise<DiscordApiResponse<T>> {
    const execute = () =>
      this.withRetry<T>(() =>
        fetch(url, {
          method: "GET",
          headers: this.getHeaders(authorization),
        }),
      );

    return this.withDelay(execute, delayType);
  }

  private async post<T>(
    url: string,
    authorization: string,
    body?: unknown,
  ): Promise<DiscordApiResponse<T>> {
    return this.withRetry<T>(() =>
      fetch(url, {
        method: "POST",
        headers: this.getHeaders(authorization),
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  }

  /**
   * PUT helper. Like `post`, this stays out of the `withDelay` flow —
   * the put-based public methods (addReaction, pinMessage) are expected
   * to be called from loops that already pace themselves externally
   * (see the seed-messages dev tool in discrub-web). withRetry still
   * runs so 429s are handled transparently.
   */
  private async put<T = void>(
    url: string,
    authorization: string,
    body?: unknown,
  ): Promise<DiscordApiResponse<T>> {
    return this.withRetry<T>(() =>
      fetch(url, {
        method: "PUT",
        headers: this.getHeaders(authorization),
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  }

  private async patch<T>(
    url: string,
    authorization: string,
    body: unknown,
  ): Promise<DiscordApiResponse<T>> {
    return this.withDelay(
      () =>
        this.withRetry<T>(() =>
          fetch(url, {
            method: "PATCH",
            headers: this.getHeaders(authorization),
            body: JSON.stringify(body),
          }),
        ),
      "delete",
    );
  }

  private async delete<T = void>(
    url: string,
    authorization: string,
  ): Promise<DiscordApiResponse<T>> {
    return this.withDelay(
      () =>
        this.withRetry<T>(() =>
          fetch(url, {
            method: "DELETE",
            headers: this.getHeaders(authorization),
          }),
        ),
      "delete",
    );
  }

  getUser = (authorization: string, userId: string) =>
    this.get<User>(
      `${this.DISCORD_USERS_ENDPOINT}/${userId}`,
      authorization,
      "search",
    );

  fetchUserData = (authorization: string) =>
    this.get<User>(`${this.DISCORD_USERS_ENDPOINT}/@me`, authorization);

  fetchGuildUser = (guildId: string, userId: string, authorization: string) =>
    this.get<GuildMemberObject>(
      `${this.DISCORD_GUILDS_ENDPOINT}/${guildId}/members/${userId}`,
      authorization,
      "search",
    );

  fetchDirectMessages = (authorization: string) =>
    this.get<Channel[]>(
      `${this.DISCORD_USERS_ENDPOINT}/@me/channels`,
      authorization,
    );

  fetchGuilds = (authorization: string) =>
    this.get<Partial<Guild>[]>(
      `${this.DISCORD_USERS_ENDPOINT}/@me/guilds`,
      authorization,
    );

  fetchRoles = (guildId: string, authorization: string) =>
    this.get<Role[]>(
      `${this.DISCORD_GUILDS_ENDPOINT}/${guildId}/roles`,
      authorization,
    );

  fetchChannels = (authorization: string, guildId: string) =>
    this.get<Channel[]>(
      `${this.DISCORD_GUILDS_ENDPOINT}/${guildId}/channels`,
      authorization,
    );

  // The guild-list endpoint (/users/@me/guilds) returns partial guilds with
  // no emoji array, so the custom emoji set must be fetched per guild here.
  fetchGuildEmojis = (guildId: string, authorization: string) =>
    this.get<Emoji[]>(
      `${this.DISCORD_GUILDS_ENDPOINT}/${guildId}/emojis`,
      authorization,
    );

  fetchChannel = (authorization: string, channelId: string) =>
    this.get<Channel>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}`,
      authorization,
      "search",
    );

  editChannel = (
    authorization: string,
    channelId: string,
    updateObj: ThreadModify | GuildChannelModify,
  ) =>
    this.patch<Channel>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}`,
      authorization,
      updateObj,
    );

  editMessage = (
    authorization: string,
    messageId: string,
    updateProps: MessageModify,
    channelId: string,
  ) =>
    this.patch<Message>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/messages/${messageId}`,
      authorization,
      updateProps,
    );

  /**
   * Post a new message to a channel.
   * POST /channels/{channelId}/messages
   *
   * Does not auto-apply the delete-delay (unlike editMessage /
   * deleteMessage) because the typical caller is a loop that paces
   * itself externally. withRetry still runs so 429 responses are
   * handled transparently.
   */
  postMessage = (
    authorization: string,
    channelId: string,
    body: MessageCreate,
  ) =>
    this.post<Message>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/messages`,
      authorization,
      body,
    );

  deleteMessage = (
    authorization: string,
    messageId: string,
    channelId: string,
  ) =>
    this.delete(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/messages/${messageId}`,
      authorization,
    );

  /**
   * Pin a message in a channel. Discord caps pinned messages at 50
   * per channel — beyond that, this returns success: false / status
   * 403, which callers should treat as an expected outcome rather
   * than a fatal error.
   * PUT /channels/{channelId}/pins/{messageId}
   */
  pinMessage = (
    authorization: string,
    channelId: string,
    messageId: string,
  ) =>
    this.put(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/pins/${messageId}`,
      authorization,
    );

  fetchMessageData = (
    authorization: string,
    lastId: string,
    channelId: string,
    queryParam: QueryStringParam = QueryStringParam.BEFORE,
  ) =>
    this.get<Message[]>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/messages?limit=${
        queryParam === QueryStringParam.AROUND ? "50" : "100"
      }${lastId.length > 0 ? `&${queryParam}=${lastId}` : ""}`,
      authorization,
      "search",
    );

  _getSearchParams = (
    guildId: string | null,
    channelId: string | null,
    searchCriteria: SearchCriteria,
  ): string => {
    const {
      userIds,
      searchAfterDate,
      searchBeforeDate,
      searchMessageContents,
      selectedHasTypes,
      isPinned,
      mentionIds,
      channelIds,
      authorType,
      attachmentExtensions,
      attachmentFilename,
    } = searchCriteria;

    const isDmSearch = !guildId && channelId;

    const urlSearchParams = new URLSearchParams({
      min_id: searchAfterDate
        ? this.generateSnowflake(searchAfterDate)
        : "null",
      max_id: searchBeforeDate
        ? this.generateSnowflake(searchBeforeDate)
        : "null",
      // One term per request; multi-term OR is iterated by the caller.
      content: searchMessageContents?.[0] || "null",
      channel_id: isDmSearch ? "null" : channelId || "null",
      include_nsfw: "true",
      pinned: isPinned,
    });

    if (urlSearchParams.get("channel_id") === "null") {
      urlSearchParams.delete("channel_id");
    }

    userIds.forEach((userId: string) => {
      urlSearchParams.append("author_id", userId);
    });
    channelIds.forEach((channelId: string) => {
      urlSearchParams.append("channel_id", channelId);
    });
    mentionIds.forEach((userId: string) => {
      urlSearchParams.append("mentions", userId);
    });
    selectedHasTypes.forEach((type: string) => {
      // Criteria saved before 1.0.16 may still carry the old `forward` value.
      urlSearchParams.append("has", type === LEGACY_FORWARD_HAS_VALUE ? HasType.FORWARD : type);
    });
    if (authorType) {
      urlSearchParams.set("author_type", authorType);
    }
    (attachmentExtensions ?? [])
      .map(normalizeAttachmentExtension)
      .filter((ext) => ext.length > 0)
      .forEach((ext) => {
        urlSearchParams.append("attachment_extension", ext);
      });
    if (attachmentFilename && attachmentFilename.trim().length > 0) {
      urlSearchParams.set("attachment_filename", attachmentFilename.trim());
    }
    const nullKeys: string[] = [];
    urlSearchParams.forEach((value, key) => {
      if (value === "null") {
        nullKeys.push(key);
      }
    });
    nullKeys.forEach((key) => {
      urlSearchParams.delete(key);
    });

    return urlSearchParams.toString();
  };

  _getSearchPath = (
    guildId: string | null,
    channelId: string | null,
    offset: number,
    searchCriteria: SearchCriteria,
  ) => {
    const searchParams = this._getSearchParams(
      guildId,
      channelId,
      searchCriteria,
    );
    const endpoint = guildId
      ? this.DISCORD_GUILDS_ENDPOINT
      : this.DISCORD_CHANNELS_ENDPOINT;
    const resourceId = guildId || channelId;
    const offsetQuery = `${offset > 0 ? `&offset=${offset}` : ""}`;
    return `${endpoint}/${resourceId}/messages/search?${searchParams}${
      offsetQuery
    }`;
  };

  fetchSearchMessageData = async (
    authorization: string,
    offset: number,
    channelId: string | null,
    guildId: string | null,
    searchCriteria: SearchCriteria,
  ): Promise<DiscordApiResponse<SearchMessageResult>> => {
    const variants = searchVariants(searchCriteria);
    if (variants.length === 1) {
      return this.get<SearchMessageResult>(
        this._getSearchPath(guildId, channelId, offset, variants[0]),
        authorization,
        "search",
      );
    }
    // Multi-term OR (#244) and multi-has OR (has-or) for single-page
    // callers (initial search, offset paging, thread search, package
    // preflight): one request per variant at the same offset, merged into
    // one page and deduped by message id. `total_results` is the sum of
    // the per-variant totals (an upper bound; the cap-shift iterator
    // refines it as duplicates surface). A 202 (not yet indexed) or a
    // failure on any variant is returned as-is so the caller's retry/error
    // handling runs unchanged.
    const seen = new Set<string>();
    const merged: Message[] = [];
    let total = 0;
    let stillIndexing = false;
    let last: DiscordApiResponse<SearchMessageResult> | null = null;
    for (const variant of variants) {
      const response = await this.get<SearchMessageResult>(
        this._getSearchPath(guildId, channelId, offset, variant),
        authorization,
        "search",
      );
      if (!response.success || !response.data || response.status === 202) {
        return response;
      }
      last = response;
      const data = response.data;
      total += data.total_results ?? 0;
      stillIndexing = stillIndexing || data.doing_deep_historical_index === true;
      const raw = data.messages || [];
      const flat: Message[] = Array.isArray(raw[0])
        ? (raw as unknown as Message[][]).flat()
        : (raw as unknown as Message[]);
      for (const m of flat) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          merged.push(m);
        }
      }
    }
    return {
      ...(last as DiscordApiResponse<SearchMessageResult>),
      data: {
        ...(last as DiscordApiResponse<SearchMessageResult>).data,
        messages: merged,
        total_results: total,
        doing_deep_historical_index: stillIndexing,
      } as SearchMessageResult,
    };
  };

  /**
   * Iterate all messages matching `criteria`, yielding one page at a time.
   *
   * Handles Discord's offset pagination (25 hits per page, max offset 5000)
   * and transparently continues past the 5000-match cap by restarting the
   * search with a `searchBeforeDate` (max_id) boundary tightened to the
   * oldest message in the previous batch. Walks newest → oldest within the
   * caller's user-supplied window; never widens the user's bounds.
   *
   * Per Discord's API docs (`docs.discord.com/developers/resources/message`):
   * - "Clients should not rely on the length of the messages array to
   *   paginate results" — search may return fewer than the page size for
   *   index-lag reasons even mid-walk. Termination uses two consecutive
   *   raw-empty pages instead.
   * - "When messages are actively being created or deleted, the
   *   total_results field may not be accurate" — totalResults shifts
   *   between pages signal a reshuffle and trigger an offset=0 reset of
   *   the current query window.
   * - 202 Accepted with `retry_after` is returned when an entity isn't yet
   *   indexed; we sleep and retry the same fetch.
   *
   * Pacing: each page fetch goes through the service's search delay
   * (unless the service was constructed with `autoDelay: false`), and
   * callers may additionally inject delay + cancellation via
   * `options.onBetweenPages` (return `true` to stop) and
   * `options.shouldStop` (polled before each request). Callers that
   * pace via `onBetweenPages` should run with `autoDelay: false` so
   * pages aren't delayed twice (#241).
   *
   * Discord's search response is shaped `Message[][]` (legacy nested
   * format); under current API each inner array contains the hit only,
   * surrounding context messages are no longer returned. Yielded pages
   * are flattened and deduplicated against previous pages — the dedup
   * Set is harmless under hits-only behavior and protects against any
   * future regression to context-bearing responses.
   */
  iterateSearchResults = async function* (
    this: DiscordService,
    options: SearchIterationOptions,
  ): AsyncGenerator<SearchIterationPage, void, void> {
    const variants = searchVariants(options.criteria);
    if (variants.length === 1) {
      yield* this._iterateSingleTermSearch({ ...options, criteria: variants[0] });
      return;
    }

    // Multi-term OR (#244) and multi-has OR (has-or): Discord's `content`
    // param takes a single term, and several `has` values must all be on
    // the same message (Images + Forwards found almost nothing), so each
    // term and has combination gets its own full cap-shifted search. Callers
    // that show a first page and stop until "Load All" (the message feed)
    // must see every term on that first page, so the first page of EVERY
    // term is fetched up front and yielded as one merged page; the
    // remaining pages of each term then follow in order. Results are
    // deduped across terms by message id; `pageIndex` stays monotonic;
    // `aggregatedCount` counts unique messages; `totalResults` is the sum
    // of each term's reported total minus the duplicates seen so far, an
    // upper bound that converges on the true unique total by the end. The
    // inter-page hook runs between every request, including term switches,
    // so the caller's pacing applies throughout.
    const seenIds = new Set<string>();
    let pageIndex = 0;
    let aggregatedCount = 0;
    let duplicates = 0;
    const termTotals: number[] = variants.map(() => 0);
    const totalSoFar = () =>
      Math.max(aggregatedCount, termTotals.reduce((sum, t) => sum + t, 0) - duplicates);
    const dedupe = (messages: Message[]): Message[] => {
      const fresh: Message[] = [];
      for (const m of messages) {
        if (seenIds.has(m.id)) {
          duplicates++;
        } else {
          seenIds.add(m.id);
          fresh.push(m);
        }
      }
      return fresh;
    };
    const paceOrStop = async (): Promise<boolean> => {
      if (options.shouldStop && (await options.shouldStop())) return true;
      if (options.onBetweenPages && (await options.onBetweenPages()) === true) return true;
      return false;
    };

    const inners = variants.map((criteria) =>
      this._iterateSingleTermSearch({ ...options, criteria }),
    );

    // Phase 1: first page of every term, merged into a single yield.
    const merged: Message[] = [];
    let stillIndexing = false;
    for (let i = 0; i < inners.length; i++) {
      if (i > 0 && (await paceOrStop())) return;
      const first = await inners[i].next();
      if (first.done) continue;
      termTotals[i] = first.value.totalResults;
      stillIndexing = stillIndexing || first.value.stillIndexing === true;
      merged.push(...dedupe(first.value.messages));
    }
    aggregatedCount += merged.length;
    yield {
      messages: merged,
      totalResults: totalSoFar(),
      pageIndex,
      aggregatedCount,
      stillIndexing,
    };
    pageIndex++;

    // Phase 2: drain the rest of each term in order.
    for (let i = 0; i < inners.length; i++) {
      if (await paceOrStop()) return;
      for await (const page of inners[i]) {
        termTotals[i] = page.totalResults;
        const fresh = dedupe(page.messages);
        aggregatedCount += fresh.length;
        yield {
          ...page,
          messages: fresh,
          totalResults: totalSoFar(),
          pageIndex,
          aggregatedCount,
        };
        pageIndex++;
      }
    }
  };

  /**
   * Single-term search iteration (the always-cap-shift engine). Public
   * callers use `iterateSearchResults`, which adds multi-term OR on top.
   */
  _iterateSingleTermSearch = async function* (
    this: DiscordService,
    options: SearchIterationOptions,
  ): AsyncGenerator<SearchIterationPage, void, void> {
    const RETRY_AFTER_DEFAULT_SECONDS = 1;
    // Safety net: terminate after this many consecutive empty Discord
    // responses. One empty response usually means the channel is
    // exhausted within the current cap-shifted window; requiring two
    // protects against transient indexer hiccups serving a momentarily-
    // empty page when matches still exist.
    const EMPTY_PAGE_TERMINATE_THRESHOLD = 2;
    // Threshold below which an early termination is "incomplete" enough
    // to warrant a synthetic final-yield with the incomplete flag. 5%
    // slack absorbs Discord-side total_results jitter; the >100 floor
    // suppresses noise on tiny match sets where a few-message gap is
    // normal.
    const INCOMPLETE_RATIO_THRESHOLD = 0.95;
    const INCOMPLETE_MIN_TOTAL = 100;

    let currentCriteria: SearchCriteria = { ...options.criteria };
    let pageIndex = 0;
    let aggregatedCount = 0;
    let consecutiveEmptyResponses = 0;
    let lastTotalResults = 0;
    // Always-cap-shift pagination: each iteration after the first sets
    // `searchBeforeDate = oldestSeenTimestamp`, narrowing the search
    // window past everything we've already yielded. Discord's `max_id`
    // is exclusive, so previously-yielded messages are structurally
    // unreachable on subsequent calls — no dedup `Set` needed, no
    // offset advancement, no reset machinery. This unifies what was
    // previously a 5-state-flag pagination model (`offset`,
    // `pendingReset`, `consecutiveEmptyPages`, `wastedResets`,
    // `prevTotalResults`) into one boundary advance per page.
    let oldestSeenTimestamp: Date | null = null;
    let previousPageIds = new Set<string>();

    // User-supplied lower bound (snowflake form) for the cap-shift
    // guard. We tighten the upper bound (max_id) every iteration; if
    // that ever drops to or below the user's lower bound, the window
    // has collapsed and we terminate. Discord would return zero
    // matches anyway; the explicit guard saves the wasted call.
    const userLowerBoundSnowflake = options.criteria.searchAfterDate
      ? this.generateSnowflake(options.criteria.searchAfterDate)
      : null;

    // Helper: yield a synthetic final page with incomplete=true if we
    // terminated substantially below totalResults (and the total is
    // big enough to be meaningful). Caller reads the flag and surfaces
    // a warning. No-op when termination was clean.
    const maybeYieldIncomplete = function* (): Generator<SearchIterationPage, void, void> {
      if (
        lastTotalResults > INCOMPLETE_MIN_TOTAL &&
        aggregatedCount < lastTotalResults * INCOMPLETE_RATIO_THRESHOLD
      ) {
        yield {
          messages: [],
          totalResults: lastTotalResults,
          pageIndex,
          aggregatedCount,
          incomplete: true,
        };
      }
    };

    while (true) {
      if (options.shouldStop && (await options.shouldStop())) return;

      // Cap-shift the search window past everything yielded so far.
      // First iteration leaves criteria as user-supplied; subsequent
      // iterations narrow `searchBeforeDate` to the oldest yielded
      // timestamp. Discord's `max_id` is exclusive so the boundary
      // message itself is structurally excluded — no dedup needed.
      if (oldestSeenTimestamp) {
        if (userLowerBoundSnowflake) {
          const newUpperSnowflake = this.generateSnowflake(oldestSeenTimestamp);
          if (BigInt(newUpperSnowflake) <= BigInt(userLowerBoundSnowflake)) {
            // Window collapsed onto user's lower bound — clean termination.
            return;
          }
        }
        currentCriteria = {
          ...currentCriteria,
          searchBeforeDate: oldestSeenTimestamp,
        };
      }

      const response = await this.fetchSearchMessageData(
        options.token,
        0, // always offset=0; pagination is cap-shift via searchBeforeDate
        options.channelId,
        options.guildId,
        currentCriteria,
      );

      // 202 Accepted: entity isn't yet indexed. Sleep retry_after and
      // refetch the same criteria. retry_after = 0 means "short delay"
      // — we use a small default.
      if (response.success && response.status === 202) {
        const retryAfter =
          (response.data as { retry_after?: number } | undefined)?.retry_after ?? 0;
        await wait(retryAfter > 0 ? retryAfter : RETRY_AFTER_DEFAULT_SECONDS);
        continue;
      }

      if (!response.success || !response.data) {
        const err = new Error(
          `Search request failed (HTTP ${response.status ?? "?"})`,
        ) as Error & { status?: number };
        err.status = response.status;
        throw err;
      }

      const searchResult = response.data as SearchMessageResult;
      const rawMessages = searchResult.messages || [];
      const flatMessages = Array.isArray(rawMessages[0])
        ? (rawMessages as unknown as Message[][]).flat()
        : (rawMessages as Message[]);

      // No-progress guard (1.0.17). Every page after the first sits under
      // an exclusive max_id at the oldest timestamp yielded so far, so a
      // page made only of messages the previous page already carried can
      // only be the boundary served again (a server that treats max_id as
      // inclusive, or an index answering the same hit). Yielding it again
      // would edit or delete the same message forever at zero delay;
      // treat the window as exhausted instead. Found on the mock Discord,
      // 2026-10-27. Only the previous page's ids are kept, so a walk over
      // a million messages holds no more than one page of them.
      if (previousPageIds.size > 0 && flatMessages.length > 0 && flatMessages.every((m) => previousPageIds.has(m.id))) {
        lastTotalResults = searchResult.total_results ?? lastTotalResults;
        yield* maybeYieldIncomplete();
        return;
      }
      previousPageIds = new Set(flatMessages.map((m) => m.id));

      // Track oldest timestamp for the next iteration's cap-shift.
      for (const m of flatMessages) {
        if (m.timestamp) {
          const ts = new Date(m.timestamp);
          if (oldestSeenTimestamp === null || ts < oldestSeenTimestamp) {
            oldestSeenTimestamp = ts;
          }
        }
      }
      aggregatedCount += flatMessages.length;

      const totalResults = searchResult.total_results ?? 0;
      lastTotalResults = totalResults;

      // Yield every page (including the first, even if empty) so
      // callers can learn totalResults up-front.
      yield {
        messages: flatMessages,
        totalResults,
        pageIndex,
        aggregatedCount,
        stillIndexing: searchResult.doing_deep_historical_index === true,
      };
      pageIndex++;

      // Initial-empty fast path: yield once with totalResults=0 + no
      // messages so the caller learns there are zero matches, then
      // terminate. Both conditions matter — total_results can be 0 in
      // tests/mocks while messages are populated (inconsistent fixture
      // shape), and we don't want to terminate on the first page in
      // that case.
      if (totalResults === 0 && flatMessages.length === 0 && pageIndex === 1) return;

      // Termination: Discord returned an empty response. Channel is
      // exhausted within the current cap-shifted window. The 2-page
      // threshold absorbs transient indexer hiccups (Discord
      // occasionally serves an empty page when matches still exist;
      // requiring two-in-a-row eliminates the false-positive). With
      // the always-cap-shift model this is the SOLE termination
      // condition beyond the user-lower-bound collapse.
      if (flatMessages.length === 0) {
        consecutiveEmptyResponses++;
        if (consecutiveEmptyResponses >= EMPTY_PAGE_TERMINATE_THRESHOLD) {
          yield* maybeYieldIncomplete();
          return;
        }
      } else {
        consecutiveEmptyResponses = 0;
      }

      // Caller-controlled inter-page hook (delay + cancel). Returning
      // `true` stops iteration before the next request.
      if (options.onBetweenPages) {
        const action = await options.onBetweenPages();
        if (action === true) return;
      }
    }
  };

  fetchPrivateThreads = (authorization: string, channelId: string) =>
    this.get<ArchivedThreadsResponse>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/threads/archived/private`,
      authorization,
      "search",
    );

  fetchPublicThreads = (authorization: string, channelId: string, before?: string) =>
    this.get<ArchivedThreadsResponse>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/threads/archived/public${before ? `?before=${before}` : ''}`,
      authorization,
      "search",
    );

  fetchActiveGuildThreads = (authorization: string, guildId: string) =>
    this.get<ArchivedThreadsResponse>(
      `${this.DISCORD_GUILDS_ENDPOINT}/${guildId}/threads/active`,
      authorization,
      "search",
    );

  fetchJoinedPrivateArchivedThreads = (authorization: string, channelId: string, before?: string) =>
    this.get<ArchivedThreadsResponse>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/users/@me/threads/archived/private${before ? `?before=${before}` : ''}`,
      authorization,
      "search",
    );

  /**
   * Search forum channel threads/posts (works with user tokens)
   * This is the same endpoint Discord's web client uses to list forum posts.
   */
  fetchForumThreadSearch = (
    authorization: string,
    channelId: string,
    options?: {
      sort_by?: 'last_message_time' | 'creation_time';
      sort_order?: 'desc' | 'asc';
      limit?: number;
      offset?: number;
      archived?: boolean;
      name?: string;
      tag_setting?: 'match_some' | 'match_all';
    }
  ) => {
    const params = new URLSearchParams();
    if (options?.sort_by) params.set('sort_by', options.sort_by);
    if (options?.sort_order) params.set('sort_order', options.sort_order);
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.offset != null) params.set('offset', String(options.offset));
    if (options?.archived != null) params.set('archived', String(options.archived));
    if (options?.name) params.set('name', options.name);
    if (options?.tag_setting) params.set('tag_setting', options.tag_setting);
    const query = params.toString();
    return this.get<ForumThreadSearchResponse>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/threads/search${query ? `?${query}` : ''}`,
      authorization,
      "search",
    );
  };

  createDm = (authorization: string, recipient_id: string) =>
    this.post<unknown>(
      `${this.DISCORD_USERS_ENDPOINT}/@me/channels`,
      authorization,
      {
        recipient_id,
      },
    );

  sendFriendRequest = (
    authorization: string,
    props: { username: string; discriminator: string },
  ) =>
    this.post<unknown>(
      `${this.DISCORD_USERS_ENDPOINT}/@me/relationships`,
      authorization,
      props,
    );

  deleteFriendRequest = (authorization: string, userId: string) =>
    this.delete<unknown>(
      `${this.DISCORD_USERS_ENDPOINT}/@me/relationships/${userId}`,
      authorization,
    );

  getRelationships = (authorization: string) =>
    this.get<unknown[]>(
      `${this.DISCORD_USERS_ENDPOINT}/@me/relationships`,
      authorization,
    );

  /**
   * Trade Discord file links for freshly signed ones. A link carries its
   * expiry in `ex` and answers 404 after it; this works on expired links,
   * on both the cdn and the media proxy host, and without the query. Read
   * the new `ex`, a fresh link can have less than a day left. At most
   * ATTACHMENT_REFRESH_LIMIT links a call.
   *
   * POST /attachments/refresh-urls
   */
  refreshAttachmentUrls = (authorization: string, urls: string[]) =>
    this.post<RefreshedAttachmentUrlsResponse>(
      `${this.DISCORD_API_URL}/attachments/refresh-urls`,
      authorization,
      { attachment_urls: urls },
    );

  downloadFile = (downloadUrl: string) =>
    this.withDelay(
      () => this.withRetry<Blob>(() => fetch(downloadUrl), true),
      "search",
    );

  getReactions = (
    authorization: string,
    channelId: string,
    messageId: string,
    emoji: string,
    type: ReactionType,
    lastId?: string | null,
  ) =>
    this.get<User[]>(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/messages/${messageId}/reactions/${emoji}?limit=100&type=${type}${
        lastId ? `&after=${lastId}` : ""
      }`,
      authorization,
      "search",
    );

  deleteReaction = (
    authorization: string,
    channelId: string,
    messageId: string,
    emoji: string,
    userId: string,
  ) =>
    this.delete(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/messages/${messageId}/reactions/${emoji}/${userId}`,
      authorization,
    );

  /**
   * Add the current user's reaction to a message.
   *
   * `emoji` should be either a unicode character (e.g. "👍") or a
   * custom emoji identifier in `name:id` form. The endpoint expects
   * the emoji URL-encoded; we encode here so callers pass the raw
   * value.
   *
   * PUT /channels/{channelId}/messages/{messageId}/reactions/{emoji}/@me
   */
  addReaction = (
    authorization: string,
    channelId: string,
    messageId: string,
    emoji: string,
  ) =>
    this.put(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
      authorization,
    );

  /**
   * Delete all reactions on a message. Requires MANAGE_MESSAGES permission.
   * DELETE /channels/{channelId}/messages/{messageId}/reactions
   */
  deleteAllReactionsFromMessage = (
    authorization: string,
    channelId: string,
    messageId: string,
  ) =>
    this.delete(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/messages/${messageId}/reactions`,
      authorization,
    );

  /**
   * Delete all reactions for a specific emoji on a message. Requires MANAGE_MESSAGES permission.
   * DELETE /channels/{channelId}/messages/{messageId}/reactions/{emoji}
   */
  deleteAllReactionsForEmoji = (
    authorization: string,
    channelId: string,
    messageId: string,
    emoji: string,
  ) =>
    this.delete(
      `${this.DISCORD_CHANNELS_ENDPOINT}/${channelId}/messages/${messageId}/reactions/${emoji}`,
      authorization,
    );
}

export { DiscordService };
export type { DiscordServiceOptions };
