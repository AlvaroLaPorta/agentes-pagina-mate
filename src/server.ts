import { createServer } from 'node:http';
import { createPedidosMinoristasAgent } from './agents/pedidos-minoristas/index.ts';
import { createLlmProvider } from './clients/llm.client.ts';
import { HttpMateApiClient } from './clients/mate-api.client.ts';
import { MetaWhatsAppClient } from './clients/whatsapp.client.ts';
import { loadRuntimeConfig, type RuntimeConfig } from './config/env.ts';
import {
  SERVICE_TOKEN_HEADER,
  verifyServiceTokenConstantTime,
} from './contracts/mate-api.contract.ts';
import { createStructuredLogger } from './core/redaction.ts';
import { DynamoDbStateStore } from './core/dynamodb-state-store.ts';
import { MessageRouter } from './core/router.ts';
import { InMemoryStateStore, type StateStore } from './core/state-store.ts';
import { runDueScheduledJobs } from './handlers/scheduler-worker.ts';
import { createWebhookHttpHandler } from './handlers/whatsapp-webhook.ts';

export function createStateStoreFromConfig(config: RuntimeConfig): StateStore {
  if (config.stateTableName) {
    return new DynamoDbStateStore({
      tableName: config.stateTableName,
      region: config.awsRegion,
      endpoint: config.dynamodbEndpoint,
    });
  }
  return new InMemoryStateStore();
}

export function createAppRuntime(
  config: RuntimeConfig,
  overrides?: { stateStore?: StateStore },
) {
  const logger = createStructuredLogger();
  const stateStore = overrides?.stateStore ?? createStateStoreFromConfig(config);
  const mateApi = new HttpMateApiClient({
    baseUrl: config.mateApiBaseUrl,
    auth: config.mateApiAuth,
    autoOpenCaja: config.mateApiAutoOpenCaja,
  });
  const whatsapp = new MetaWhatsAppClient({
    phoneNumberId: config.whatsappPhoneNumberId,
    accessToken: config.whatsappAccessToken,
  });
  const llm = createLlmProvider({
    provider: config.llmProvider,
    geminiApiKey: config.geminiApiKey,
    geminiModel: config.geminiModel,
  });

  const minoristasAgent = createPedidosMinoristasAgent({
    config: config.agentConfig,
    mateApi,
    whatsapp,
    llm,
  });

  const router = new MessageRouter({
    adminPhones: config.adminPhones,
    agents: [minoristasAgent],
    stateStore,
    logger,
  });

  const webhookDeps = {
    verifyToken: config.whatsappVerifyToken,
    appSecret: config.whatsappAppSecret,
    stateStore,
    router,
    logger,
  };

  const schedulerDeps = {
    config: config.agentConfig,
    mateApi,
    whatsapp,
    stateStore,
    logger,
  };

  return { logger, stateStore, mateApi, whatsapp, llm, router, webhookDeps, schedulerDeps };
}

export function startLocalServer(config: RuntimeConfig = loadRuntimeConfig()) {
  const runtime = createAppRuntime(config);
  const webhookHandler = createWebhookHttpHandler(runtime.webhookDeps);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(
          JSON.stringify({
            ok: true,
            service: 'agentes-pagina-mate',
            llmProvider: config.llmProvider,
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/internal/scheduler/run') {
        const token = Array.isArray(req.headers[SERVICE_TOKEN_HEADER])
          ? req.headers[SERVICE_TOKEN_HEADER][0]
          : req.headers[SERVICE_TOKEN_HEADER];
        if (!verifyServiceTokenConstantTime(token, config.internalSchedulerToken)) {
          res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'No autorizado.' }));
          return;
        }
        const summary = await runDueScheduledJobs(runtime.schedulerDeps);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, summary }));
        return;
      }

      await webhookHandler(req, res);
    } catch (err) {
      runtime.logger.error('server.unhandled_request_error', {
        error: err instanceof Error ? err : new Error('Unknown error'),
      });
      if (!res.headersSent) {
        res.writeHead(500, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, error: 'Error interno del servidor.' }));
      }
    }
  });

  server.listen(config.port, '127.0.0.1', () => {
    runtime.logger.info('server.started', {
      port: config.port,
      llmProvider: config.llmProvider,
    });
  });

  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startLocalServer();
}
