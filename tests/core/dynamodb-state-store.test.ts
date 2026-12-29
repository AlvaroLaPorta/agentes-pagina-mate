import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DynamoDbStateStore,
  type DynamoDbDocumentSender,
} from '../../src/core/dynamodb-state-store.ts';
import {
  InMemoryStateStore,
  type ConversationState,
  type OrderClaimRecord,
  type ScheduledJob,
} from '../../src/core/state-store.ts';
import { loadRuntimeConfig } from '../../src/config/env.ts';
import { createStateStoreFromConfig } from '../../src/server.ts';

class FakeDynamoDbSingleTable implements DynamoDbDocumentSender {
  readonly items = new Map<string, Record<string, unknown>>();
  readonly commandsSent: string[] = [];
  private readonly pageSize: number;

  constructor(pageSize = 2) {
    this.pageSize = pageSize;
  }

  private compositeKey(pk: string, sk: string): string {
    return `${pk}||${sk}`;
  }

  async send(command: unknown): Promise<unknown> {
    if (command instanceof PutCommand) {
      this.commandsSent.push('PutCommand');
      const input = command.input;
      const item = input.Item as Record<string, unknown>;
      const key = this.compositeKey(String(item.PK), String(item.SK));
      const existing = this.items.get(key);

      if (input.ConditionExpression === 'attribute_not_exists(PK) OR #ttl <= :now') {
        const now = Number(input.ExpressionAttributeValues?.[':now'] ?? 0);
        if (existing && Number(existing.ttl ?? 0) > now) {
          const err = new Error('The conditional request failed');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
      }

      this.items.set(key, structuredClone(item));
      return {};
    }

    if (command instanceof GetCommand) {
      this.commandsSent.push('GetCommand');
      const keyObj = command.input.Key as Record<string, unknown>;
      const key = this.compositeKey(String(keyObj.PK), String(keyObj.SK));
      const found = this.items.get(key);
      return { Item: found ? structuredClone(found) : undefined };
    }

    if (command instanceof DeleteCommand) {
      this.commandsSent.push('DeleteCommand');
      const keyObj = command.input.Key as Record<string, unknown>;
      this.items.delete(this.compositeKey(String(keyObj.PK), String(keyObj.SK)));
      return {};
    }

    if (command instanceof UpdateCommand) {
      this.commandsSent.push('UpdateCommand');
      const input = command.input;
      const keyObj = input.Key as Record<string, unknown>;
      const key = this.compositeKey(String(keyObj.PK), String(keyObj.SK));
      const existing = this.items.get(key);

      if (input.ConditionExpression === 'attribute_exists(PK)' && !existing) {
        const err = new Error('The conditional request failed');
        err.name = 'ConditionalCheckFailedException';
        throw err;
      }
      if (!existing) return {};

      const values = input.ExpressionAttributeValues ?? {};
      if (':status' in values) existing.status = values[':status'];
      if (':gsi2pk' in values) existing.GSI2PK = values[':gsi2pk'];
      this.items.set(key, existing);
      return {};
    }

    if (command instanceof QueryCommand) {
      this.commandsSent.push('QueryCommand');
      const input = command.input;
      const values = input.ExpressionAttributeValues ?? {};
      const indexName = input.IndexName;

      const pkAttr = indexName === 'GSI1' ? 'GSI1PK' : indexName === 'GSI2' ? 'GSI2PK' : 'PK';
      const skAttr = indexName === 'GSI1' ? 'GSI1SK' : indexName === 'GSI2' ? 'GSI2SK' : 'SK';

      const targetPk = String(values[':pk']);
      const skPrefix = values[':skPrefix'] !== undefined ? String(values[':skPrefix']) : null;
      const maxSk = values[':maxSk'] !== undefined ? String(values[':maxSk']) : null;

      const matching = Array.from(this.items.values())
        .filter((it) => {
          if (it[pkAttr] !== targetPk) return false;
          const skVal = String(it[skAttr] ?? '');
          if (skPrefix !== null && !skVal.startsWith(skPrefix)) return false;
          if (maxSk !== null && skVal > maxSk) return false;
          return true;
        })
        .sort((a, b) => String(a[skAttr]).localeCompare(String(b[skAttr])));

      const startIdx = Number(input.ExclusiveStartKey?.offset ?? 0);
      const effectiveLimit = input.Limit ? Math.min(input.Limit, this.pageSize) : this.pageSize;
      const slice = matching.slice(startIdx, startIdx + effectiveLimit).map((x) => structuredClone(x));
      const hasMore = startIdx + slice.length < matching.length && !input.Limit;

      return {
        Items: slice,
        ...(hasMore ? { LastEvaluatedKey: { offset: startIdx + slice.length } } : {}),
      };
    }

    throw new Error(`Comando DynamoDB no soportado en simulador: ${String(command)}`);
  }
}

describe('DynamoDbStateStore (single-table + GSI1 + GSI2 + TTL)', () => {
  it('deduplica wamid atomicamente con TTL, permite reintento tras expirar o releaseMessageId', async () => {
    let clockMs = Date.parse('2026-12-29T10:00:00.000Z');
    const fake = new FakeDynamoDbSingleTable();
    const store = new DynamoDbStateStore({
      tableName: 'agentes-mate-test-state',
      docClient: fake,
      now: () => new Date(clockMs),
    });

    assert.equal(await store.tryAcquireMessageId('wamid.1', 60), true);
    assert.equal(await store.tryAcquireMessageId('wamid.1', 60), false);

    // Al vencer el TTL logico (aunque DynamoDB aun no haya purgado el item), permite adquirir
    clockMs += 61_000;
    assert.equal(await store.tryAcquireMessageId('wamid.1', 60), true);

    // Liberacion por error transitorio permite reintento inmediato de Meta
    await store.releaseMessageId('wamid.1');
    assert.equal(await store.tryAcquireMessageId('wamid.1', 60), true);
  });

  it('persiste conversaciones, limpia metadatos single-table y usa GSI1 disperso por orden', async () => {
    const fake = new FakeDynamoDbSingleTable();
    const store = new DynamoDbStateStore({
      tableName: 'agentes-mate-test-state',
      docClient: fake,
    });

    const conv: ConversationState = {
      phoneKey: '5491155551234',
      customerPhone: '5491155551234',
      activeAgent: 'pedidos-minoristas',
      activeOrderId: 77,
      stage: 'awaiting_payment',
      handoffActive: false,
      handoffReason: null,
      lastCustomerMessageAt: '2026-12-29T10:05:00.000Z',
      reminderSentForOrderId: null,
      deliveryCheckSentForOrderId: null,
      pendingReceipt: null,
      updatedAt: '2026-12-29T10:05:00.000Z',
    };

    await store.saveConversation(conv);

    const byPhone = await store.getConversation('5491155551234');
    assert.deepEqual(byPhone, conv);
    assert.equal('PK' in (byPhone as unknown as Record<string, unknown>), false);

    const byOrder = await store.findConversationByOrderId(77);
    assert.deepEqual(byOrder, conv);

    // Al limpiar activeOrderId, la conversacion sale del GSI1 disperso
    await store.saveConversation({ ...conv, activeOrderId: null, stage: 'completed' });
    assert.equal(await store.findConversationByOrderId(77), null);
  });

  it('pagina reclamos por orden y administra jobs programados en GSI1/GSI2 sin Scan', async () => {
    const fake = new FakeDynamoDbSingleTable(1); // fuerza paginacion de 1 item por pagina
    const store = new DynamoDbStateStore({
      tableName: 'agentes-mate-test-state',
      docClient: fake,
    });

    const claim1: OrderClaimRecord = {
      id: 'claim-1',
      ordenId: 90,
      customerPhone: '5491155559999',
      description: 'Bombilla doblada',
      mediaId: 'media-1',
      status: 'open',
      createdAt: '2026-12-29T11:00:00.000Z',
      resolvedAt: null,
    };
    const claim2: OrderClaimRecord = {
      ...claim1,
      id: 'claim-2',
      description: 'Caja abollada',
      mediaId: null,
    };
    await store.saveClaim(claim1);
    await store.saveClaim(claim2);

    const claims = await store.listClaimsByOrder(90);
    assert.equal(claims.length, 2);
    assert.deepEqual(
      claims.map((c) => c.id),
      ['claim-1', 'claim-2'],
    );

    const due1: ScheduledJob = {
      id: 'job-rem-90',
      type: 'payment_reminder_24h',
      ordenId: 90,
      phoneKey: '5491155559999',
      runAt: '2026-12-29T12:00:00.000Z',
      status: 'pending',
      createdAt: '2026-12-29T10:00:00.000Z',
    };
    const due2: ScheduledJob = {
      id: 'job-del-90',
      type: 'delivery_check_2h',
      ordenId: 90,
      phoneKey: '5491155559999',
      runAt: '2026-12-29T12:30:00.000Z',
      status: 'pending',
      createdAt: '2026-12-29T10:30:00.000Z',
    };
    const future: ScheduledJob = {
      id: 'job-rem-91',
      type: 'payment_reminder_24h',
      ordenId: 91,
      phoneKey: '5491155558888',
      runAt: '2026-12-29T18:00:00.000Z',
      status: 'pending',
      createdAt: '2026-12-29T10:00:00.000Z',
    };

    await store.scheduleJob(due1);
    await store.scheduleJob(due2);
    await store.scheduleJob(future);

    const dueAt13 = await store.listDueJobs('2026-12-29T13:00:00.000Z');
    assert.deepEqual(
      dueAt13.map((j) => j.id),
      ['job-rem-90', 'job-del-90'],
    );

    // Completar job-rem-90 lo saca de GSI2 pending
    await store.updateJobStatus('job-rem-90', 'completed');
    const dueAfterComplete = await store.listDueJobs('2026-12-29T13:00:00.000Z');
    assert.deepEqual(
      dueAfterComplete.map((j) => j.id),
      ['job-del-90'],
    );

    // Actualizar un job inexistente no crea registros fantasma ni lanza error
    await store.updateJobStatus('job-inexistente', 'cancelled');
    assert.equal(fake.items.has('JOB#job-inexistente||SCHED'), false);

    // Cancelar jobs pendientes de la orden 90 deja intacta la orden 91
    await store.cancelPendingJobsForOrder(90, 'delivery_check_2h');
    assert.equal((await store.listDueJobs('2026-12-29T13:00:00.000Z')).length, 0);
    assert.deepEqual(
      (await store.listDueJobs('2026-12-29T19:00:00.000Z')).map((j) => j.id),
      ['job-rem-91'],
    );

    // Ninguna operacion usa ScanCommand
    assert.equal(fake.commandsSent.includes('ScanCommand'), false);
  });

  it('selecciona InMemoryStateStore por defecto y DynamoDbStateStore cuando STATE_TABLE_NAME esta definido', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      LLM_PROVIDER: 'mock',
      WHATSAPP_VERIFY_TOKEN: 'verify',
      WHATSAPP_APP_SECRET: 'secret',
      WHATSAPP_PHONE_NUMBER_ID: '123',
      WHATSAPP_ACCESS_TOKEN: 'token',
      MATE_API_BASE_URL: 'http://127.0.0.1:3000',
      MATE_API_AUTH_MODE: 'admin_login',
      MATE_API_ADMIN_EMAIL: 'admin@demo.local',
      MATE_API_ADMIN_PASSWORD: 'secret',
      ADMIN_PHONES: '5491100001111',
      BANK_ALIAS: 'ALIAS',
      BANK_CBU: '0000000000000000000000',
      BANK_TITULAR: 'Titular',
      PICKUP_ADDRESS: 'Calle 123',
      PICKUP_HOURS: '10-18h',
    };

    const memStore = createStateStoreFromConfig(loadRuntimeConfig(baseEnv));
    assert.equal(memStore instanceof InMemoryStateStore, true);

    const ddbStore = createStateStoreFromConfig(
      loadRuntimeConfig({
        ...baseEnv,
        STATE_TABLE_NAME: 'agentes-pagina-mate-dev-state',
        AWS_REGION: 'sa-east-1',
        DYNAMODB_ENDPOINT: 'http://127.0.0.1:8000',
      }),
    );
    assert.equal(ddbStore instanceof DynamoDbStateStore, true);
    if (ddbStore instanceof DynamoDbStateStore) {
      ddbStore.destroy();
    }
  });
});
