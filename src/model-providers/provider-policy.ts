import { CircuitBreakerPolicy, RetryPolicy, TRANSIENT_FAILURES } from "@agboss/core/models";
import { minutes, seconds } from "@agboss/core/units";

/** What every metered API provider of the factory shares: bounded calls, a few retries, a breaker. */
export const API_PROVIDER_POLICY = {
  timeout: minutes(2),
  maxStreamDuration: minutes(10),
  retryPolicy: RetryPolicy.exponential({
    maxAttempts: 3,
    initialDelay: seconds(1),
    maxDelay: seconds(20),
    jitter: true,
    retryOn: TRANSIENT_FAILURES,
  }),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 5,
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
} as const;
