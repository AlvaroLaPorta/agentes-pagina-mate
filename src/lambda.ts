import { loadRuntimeConfig } from './config/env.ts';
import { runDueScheduledJobs } from './handlers/scheduler-worker.ts';
import {
  META_SIGNATURE_HEADER,
  handleVerifyWebhook,
  handleWebhookPost,
} from './handlers/whatsapp-webhook.ts';
import { createAppRuntime } from './server.ts';

export interface ApiGatewayHttpV2Event {
  requestContext?: { http?: { method?: string; path?: string } };
  rawPath?: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
}

export interface ApiGatewayHttpV2Result {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

let cachedRuntime: ReturnType<typeof createAppRuntime> | null = null;

export function resetLambdaRuntimeCache(): void {
  cachedRuntime = null;
}

function getRuntime() {
  if (!cachedRuntime) {
    cachedRuntime = createAppRuntime(loadRuntimeConfig());
  }
  return cachedRuntime;
}

export async function webhookHandler(
  event: ApiGatewayHttpV2Event,
): Promise<ApiGatewayHttpV2Result> {
  const method = (event.requestContext?.http?.method ?? 'GET').toUpperCase();
  const path = event.rawPath ?? event.requestContext?.http?.path ?? '/';

  // /health responde antes de inicializar secretos para que sondas de infra no fallen en boot
  if (method === 'GET' && path === '/health') {
    return {
      statusCode: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
      body: JSON.stringify({ ok: true, service: 'agentes-pagina-mate' }),
    };
  }

  if (path !== '/webhook/whatsapp') {
    return {
      statusCode: 404,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ ok: false, error: 'Ruta no encontrada.' }),
    };
  }

  const runtime = getRuntime();

  if (method === 'GET') {
    const params = new URLSearchParams(event.rawQueryString ?? '');
    const res = handleVerifyWebhook(
      params,
      runtime.webhookDeps.verifyToken,
      runtime.logger,
    );
    return {
      statusCode: res.statusCode,
      headers: { 'content-type': res.contentType, 'cache-control': 'no-store' },
      body: res.body,
    };
  }

  if (method === 'POST') {
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body ?? '', 'base64')
      : Buffer.from(event.body ?? '', 'utf8');

    const normalizedHeaders: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(event.headers ?? {})) {
      normalizedHeaders[k.toLowerCase()] = v;
    }

    const result = await handleWebhookPost(
      rawBody,
      normalizedHeaders[META_SIGNATURE_HEADER],
      runtime.webhookDeps,
    );

    return {
      statusCode: result.statusCode,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      body: JSON.stringify(result.body),
    };
  }

  return {
    statusCode: 405,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ ok: false, error: 'Método no permitido.' }),
  };
}

export async function schedulerHandler() {
  const runtime = getRuntime();
  const summary = await runDueScheduledJobs(runtime.schedulerDeps);
  runtime.logger.info('lambda.scheduler_completed', {
    checked: summary.checked,
    remindersSent: summary.remindersSent,
    deliveryChecksSent: summary.deliveryChecksSent,
    cancelled: summary.cancelled,
    failed: summary.failed,
  });
  return { ok: true, summary };
}
