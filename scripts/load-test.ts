/**
 * Load test against a running stack (default: the docker compose gateway, 3 replicas).
 *
 *   bun run stack:up
 *   bun run test:load                       # defaults below
 *   DURATION_S=60 CONCURRENCY=64 bun run test:load
 *
 * Workload (closed loop, CONCURRENCY virtual providers):
 *   - WALLETS wallets opened with 10000.00 BRL; HOT_SHARE of the traffic goes to ONE hot wallet;
 *   - 70% BET (1–20 BRL), 20% WIN, 10% exact resend of an earlier request (same Idempotency-Key);
 *   - every request carries a unique Idempotency-Key except the resends.
 * Measured: throughput, latency percentiles per outcome, HTTP status mix, error rate, lock conflicts,
 * retries, wallet lock wait, outbox lag; afterwards every wallet is reconciled.
 */
const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const DURATION_S = Number(process.env.DURATION_S ?? 30);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 32);
const WALLETS = Number(process.env.WALLETS ?? 50);
const HOT_SHARE = Number(process.env.HOT_SHARE ?? 0.2);

interface Wallet {
  id: string;
  playerId: string;
}
interface Sent {
  key: string;
  body: Record<string, unknown>;
}
interface Sample {
  ms: number;
  status: number;
  kind: 'new' | 'resend';
}

const percentile = (values: number[], p: number): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number;
};
const round = (n: number) => Math.round(n * 100) / 100;

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const response = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

/** Prometheus text → per-instance values (the gateway round-robins, so we sample several times). */
async function scrapeAll(samples = 12): Promise<Map<string, string>> {
  const perInstance = new Map<string, string>();
  for (let i = 0; i < samples; i += 1) {
    const text = await (await fetch(`${BASE_URL}/metrics`)).text();
    const instance = /instance="([^"]+)"/.exec(text)?.[1] ?? `unknown-${i}`;
    perInstance.set(instance, text);
  }
  return perInstance;
}

function sumMetric(texts: Iterable<string>, name: string, filter: (line: string) => boolean = () => true): number {
  let total = 0;
  for (const text of texts) {
    for (const line of text.split('\n')) {
      if ((line.startsWith(`${name}{`) || line.startsWith(`${name} `)) && filter(line)) {
        total += Number(line.split(' ').at(-1));
      }
    }
  }
  return total;
}

async function main(): Promise<void> {
  const ready = await fetch(`${BASE_URL}/health/ready`).catch(() => undefined);
  if (!ready?.ok) throw new Error(`stack not ready at ${BASE_URL} (run: bun run stack:up)`);
  const before = await scrapeAll();

  const wallets: Wallet[] = [];
  for (let i = 0; i < WALLETS; i += 1) {
    const playerId = crypto.randomUUID();
    const created = await post('/wallets', { playerId, initialBalance: { amount: '10000.00', currency: 'BRL' } });
    if (created.status !== 201) throw new Error(`wallet creation failed: ${created.status}`);
    wallets.push({ id: created.body.id, playerId });
  }
  const hot = wallets[0] as Wallet;

  const samples: Sample[] = [];
  const sent: Sent[] = [];
  let networkErrors = 0;
  let maxOutboxLag = 0;
  let maxOutboxPending = 0;
  const deadline = Date.now() + DURATION_S * 1000;

  const lagSampler = (async () => {
    while (Date.now() < deadline + 2_000) {
      const text = await (await fetch(`${BASE_URL}/metrics`).catch(() => undefined))?.text();
      if (text) {
        maxOutboxLag = Math.max(maxOutboxLag, sumMetric([text], 'wagering_outbox_lag_seconds'));
        maxOutboxPending = Math.max(maxOutboxPending, sumMetric([text], 'wagering_outbox_pending'));
      }
      await Bun.sleep(500);
    }
  })();

  const worker = async () => {
    while (Date.now() < deadline) {
      const roll = Math.random();
      let request: Sent;
      let kind: Sample['kind'] = 'new';
      if (roll < 0.1 && sent.length > 0) {
        request = sent[Math.floor(Math.random() * sent.length)] as Sent;
        kind = 'resend';
      } else {
        const wallet = Math.random() < HOT_SHARE ? hot : (wallets[Math.floor(Math.random() * wallets.length)] as Wallet);
        const external = `load-${crypto.randomUUID()}`;
        const amount = `${1 + Math.floor(Math.random() * 20)}.${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`;
        request = {
          key: `load:${external}`,
          body: {
            providerId: 'load',
            externalTransactionId: external,
            playerId: wallet.playerId,
            walletId: wallet.id,
            roundId: `round-${Math.floor(Math.random() * 1000)}`,
            gameId: 'load-test',
            kind: roll < 0.3 ? 'WIN' : 'BET',
            money: { amount, currency: 'BRL' },
          },
        };
        sent.push(request);
      }
      const startedAt = performance.now();
      try {
        const response = await post('/wagering/transactions', request.body, { 'Idempotency-Key': request.key });
        samples.push({ ms: performance.now() - startedAt, status: response.status, kind });
      } catch {
        networkErrors += 1;
      }
    }
  };

  const startedAt = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const elapsedS = (performance.now() - startedAt) / 1000;
  await lagSampler;

  // Let the outbox drain, then reconcile every wallet.
  let pending = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 60 && pending > 0; i += 1) {
    pending = sumMetric((await scrapeAll(6)).values(), 'wagering_outbox_pending');
    if (pending > 0) await Bun.sleep(500);
  }
  let inconsistent = 0;
  for (const wallet of wallets) {
    const result = await post(`/wallets/${wallet.id}/reconciliation`, {});
    if (!result.body.consistent) inconsistent += 1;
  }
  const after = await scrapeAll();

  const delta = (name: string, filter?: (line: string) => boolean) =>
    sumMetric(after.values(), name, filter) - sumMetric(before.values(), name, filter);
  const byStatus = new Map<number, number>();
  for (const sample of samples) byStatus.set(sample.status, (byStatus.get(sample.status) ?? 0) + 1);
  const latencies = samples.map((s) => s.ms);
  const newLatencies = samples.filter((s) => s.kind === 'new').map((s) => s.ms);
  const resendLatencies = samples.filter((s) => s.kind === 'resend').map((s) => s.ms);
  const serverErrors = samples.filter((s) => s.status >= 500).length;
  const lockWaitCount = delta('wagering_wallet_lock_wait_seconds_count');
  const lockWaitSum = delta('wagering_wallet_lock_wait_seconds_sum');

  const report = {
    environment: {
      baseUrl: BASE_URL,
      instances: after.size,
      durationS: DURATION_S,
      concurrency: CONCURRENCY,
      wallets: WALLETS,
      hotWalletShare: HOT_SHARE,
      bun: Bun.version,
      platform: `${process.platform}/${process.arch}`,
    },
    requests: samples.length,
    throughputRps: round(samples.length / elapsedS),
    latencyMs: {
      all: { p50: round(percentile(latencies, 50)), p95: round(percentile(latencies, 95)), p99: round(percentile(latencies, 99)), max: round(Math.max(0, ...latencies)) },
      newRequests: { p50: round(percentile(newLatencies, 50)), p95: round(percentile(newLatencies, 95)), p99: round(percentile(newLatencies, 99)) },
      idempotentResends: { p50: round(percentile(resendLatencies, 50)), p95: round(percentile(resendLatencies, 95)), p99: round(percentile(resendLatencies, 99)) },
    },
    httpStatus: Object.fromEntries([...byStatus.entries()].sort()),
    errorRate: round(((serverErrors + networkErrors) / Math.max(1, samples.length + networkErrors)) * 100),
    networkErrors,
    duplicatesDetected: delta('wagering_duplicates_detected_total'),
    lockConflicts: delta('wagering_lock_conflicts_total'),
    retries: delta('wagering_retries_total'),
    walletLockWaitMeanMs: round(lockWaitCount > 0 ? (lockWaitSum / lockWaitCount) * 1000 : 0),
    outbox: { maxLagSeconds: round(maxOutboxLag), maxPending: maxOutboxPending, pendingAfterDrain: pending },
    reconciliation: { wallets: wallets.length, inconsistent },
  };
  console.log(JSON.stringify(report, null, 2));
  if (inconsistent > 0 || serverErrors > 0) process.exitCode = 1;
}

await main();

export {};
