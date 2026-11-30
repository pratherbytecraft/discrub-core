import { beforeEach } from 'vitest';
import { setCallGate, resetNetworkRetry, setNetworkRetry } from './services/discord-service.ts';

// Every API call waits its turn at a shared gate (500 ms apart by default).
// The suite runs with it off so each test's own timing is the only timing.
beforeEach(() => {
  setCallGate({ minGapMs: 0 });
  // A request that gets no answer is tried again after 10 s and 30 s by
  // default. Off here; the retry tests turn it on with short waits.
  resetNetworkRetry();
  setNetworkRetry({ waitSecs: [] });
});
