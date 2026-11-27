import { GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { Controller, Get, Header, Inject, Res } from '@nestjs/common';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { Response } from 'express';
import { APP_CONFIG, type AppConfig } from '../../../infrastructure/config/app-config';
import { resolveQueueUrl } from '../../../infrastructure/messaging/sqs';
import { PrometheusMetrics } from '../../../infrastructure/observability/prometheus-metrics';
import { Public } from '../auth/provider-auth';
import { ORM, SQS_CLIENT } from '../../../tokens';

const CHECK_TIMEOUT_MS = 2_000;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

@Public()
@Controller()
export class HealthController {
  constructor(
    @Inject(ORM) private readonly orm: MikroORM,
    @Inject(SQS_CLIENT) private readonly sqs: SQSClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PrometheusMetrics) private readonly metrics: PrometheusMetrics,
  ) {}

  /** Liveness: the process is up and its event loop answers. No dependency checks. */
  @Get('health/live')
  live(): { status: string; instanceId: string } {
    return { status: 'ok', instanceId: this.config.instanceId };
  }

  /** Readiness: PostgreSQL and SQS reachable. 503 tells the load balancer to stop routing here. */
  @Get('health/ready')
  async ready(@Res({ passthrough: true }) response: Response): Promise<Record<string, unknown>> {
    const [postgres, sqs] = await Promise.all([this.check(() => this.pingDatabase()), this.check(() => this.pingQueue())]);
    const ok = postgres.status === 'up' && sqs.status === 'up';
    response.status(ok ? 200 : 503);
    return { status: ok ? 'ok' : 'unavailable', instanceId: this.config.instanceId, checks: { postgres, sqs } };
  }

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async prometheus(): Promise<string> {
    return this.metrics.registry.metrics();
  }

  private async pingDatabase(): Promise<void> {
    await withTimeout(this.orm.em.fork().execute('select 1'), CHECK_TIMEOUT_MS);
  }

  private async pingQueue(): Promise<void> {
    const queueUrl = await withTimeout(resolveQueueUrl(this.sqs, this.config.sqs.wagerQueueName), CHECK_TIMEOUT_MS);
    await withTimeout(
      this.sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] })),
      CHECK_TIMEOUT_MS,
    );
  }

  private async check(probe: () => Promise<void>): Promise<{ status: 'up' | 'down'; latencyMs: number; error?: string }> {
    const startedAt = performance.now();
    try {
      await probe();
      return { status: 'up', latencyMs: Math.round(performance.now() - startedAt) };
    } catch (error) {
      return {
        status: 'down',
        latencyMs: Math.round(performance.now() - startedAt),
        error: error instanceof Error ? error.message.split('\n')[0] : 'unreachable',
      };
    }
  }
}
