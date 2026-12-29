import { DynamoDBClient, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  DynamoDbKeys,
  type ConversationState,
  type OrderClaimRecord,
  type ScheduledJob,
  type ScheduledJobType,
  type StateStore,
} from './state-store.ts';

export interface DynamoDbDocumentSender {
  send(command: unknown): Promise<unknown>;
}

export interface DynamoDbStateStoreOptions {
  tableName: string;
  region?: string;
  endpoint?: string;
  clientConfig?: DynamoDBClientConfig;
  docClient?: DynamoDbDocumentSender;
  now?: () => Date;
}

interface DynamoDbQueryOutput {
  Items?: Array<Record<string, unknown>>;
  LastEvaluatedKey?: Record<string, unknown>;
}

interface DynamoDbGetOutput {
  Item?: Record<string, unknown>;
}

function isConditionalCheckFailed(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'name' in err &&
    (err as { name?: unknown }).name === 'ConditionalCheckFailedException'
  );
}

function stripDynamoMeta(item: Record<string, unknown>): Record<string, unknown> {
  const {
    PK: _pk,
    SK: _sk,
    GSI1PK: _g1pk,
    GSI1SK: _g1sk,
    GSI2PK: _g2pk,
    GSI2SK: _g2sk,
    entityType: _entityType,
    ttl: _ttl,
    ...rest
  } = item;
  return rest;
}

function toConversationState(item: Record<string, unknown>): ConversationState {
  return stripDynamoMeta(item) as unknown as ConversationState;
}

function toClaimRecord(item: Record<string, unknown>): OrderClaimRecord {
  return stripDynamoMeta(item) as unknown as OrderClaimRecord;
}

function toScheduledJob(item: Record<string, unknown>): ScheduledJob {
  return stripDynamoMeta(item) as unknown as ScheduledJob;
}

/**
 * Adaptador persistente de StateStore sobre Amazon DynamoDB (single-table + GSI1 + GSI2 + TTL).
 * Alineado con los permisos minimos de `infra/aws/template.yaml` (solo GetItem, PutItem,
 * UpdateItem, DeleteItem y Query; sin Scan).
 */
export class DynamoDbStateStore implements StateStore {
  private readonly tableName: string;
  private readonly docClient: DynamoDbDocumentSender;
  private readonly ownedRawClient: DynamoDBClient | null;
  private readonly now: () => Date;

  constructor(options: DynamoDbStateStoreOptions) {
    const tableName = options.tableName.trim();
    if (!tableName) {
      throw new Error('tableName es obligatorio para DynamoDbStateStore.');
    }
    this.tableName = tableName;
    this.now = options.now ?? (() => new Date());

    if (options.docClient) {
      this.docClient = options.docClient;
      this.ownedRawClient = null;
    } else {
      const clientConfig: DynamoDBClientConfig = {
        ...options.clientConfig,
        ...(options.region ? { region: options.region } : {}),
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      };
      this.ownedRawClient = new DynamoDBClient(clientConfig);
      this.docClient = DynamoDBDocumentClient.from(this.ownedRawClient, {
        marshallOptions: {
          removeUndefinedValues: true,
        },
      });
    }
  }

  destroy(): void {
    this.ownedRawClient?.destroy();
  }

  async tryAcquireMessageId(wamid: string, ttlSeconds = 86_400): Promise<boolean> {
    const nowDate = this.now();
    const nowEpochSec = Math.floor(nowDate.getTime() / 1000);
    const expiresAt = nowEpochSec + Math.max(1, Math.floor(ttlSeconds));

    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...DynamoDbKeys.dedup(wamid),
            entityType: 'DEDUP',
            wamid,
            ttl: expiresAt,
            acquiredAt: nowDate.toISOString(),
          },
          ConditionExpression: 'attribute_not_exists(PK) OR #ttl <= :now',
          ExpressionAttributeNames: {
            '#ttl': 'ttl',
          },
          ExpressionAttributeValues: {
            ':now': nowEpochSec,
          },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        return false;
      }
      throw err;
    }
  }

  async releaseMessageId(wamid: string): Promise<void> {
    await this.docClient.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: DynamoDbKeys.dedup(wamid),
      }),
    );
  }

  async getConversation(phoneKey: string): Promise<ConversationState | null> {
    const res = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `CONV#${phoneKey}`, SK: 'STATE' },
      }),
    )) as DynamoDbGetOutput;

    return res.Item ? toConversationState(res.Item) : null;
  }

  async saveConversation(state: ConversationState): Promise<void> {
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...DynamoDbKeys.conversation(state.phoneKey, state.activeOrderId),
          entityType: 'CONVERSATION',
          ...state,
        },
      }),
    );
  }

  async findConversationByOrderId(ordenId: number): Promise<ConversationState | null> {
    const res = (await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :skPrefix)',
        ExpressionAttributeValues: {
          ':pk': `ORDER#${ordenId}`,
          ':skPrefix': 'CONV#',
        },
        Limit: 1,
      }),
    )) as DynamoDbQueryOutput;

    const first = res.Items?.[0];
    return first ? toConversationState(first) : null;
  }

  async saveClaim(claim: OrderClaimRecord): Promise<void> {
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...DynamoDbKeys.claim(claim.ordenId, claim.id),
          entityType: 'CLAIM',
          ...claim,
        },
      }),
    );
  }

  async listClaimsByOrder(ordenId: number): Promise<OrderClaimRecord[]> {
    const items = await this.queryAll({
      TableName: this.tableName,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': `ORDER#${ordenId}`,
        ':skPrefix': 'CLAIM#',
      },
    });
    return items.map(toClaimRecord);
  }

  async scheduleJob(job: ScheduledJob): Promise<void> {
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...DynamoDbKeys.job(job),
          entityType: 'JOB',
          ...job,
        },
      }),
    );
  }

  async listDueJobs(nowIso: string): Promise<ScheduledJob[]> {
    const nowMs = Date.parse(nowIso);
    const items = await this.queryAll({
      TableName: this.tableName,
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND GSI2SK <= :maxSk',
      ExpressionAttributeValues: {
        ':pk': 'JOB_STATUS#pending',
        ':maxSk': `${nowIso}#\uffff`,
      },
    });

    return items
      .map(toScheduledJob)
      .filter((job) => job.status === 'pending' && Date.parse(job.runAt) <= nowMs);
  }

  async updateJobStatus(jobId: string, status: ScheduledJob['status']): Promise<void> {
    try {
      await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'SCHED' },
          UpdateExpression: 'SET #status = :status, GSI2PK = :gsi2pk',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeNames: {
            '#status': 'status',
          },
          ExpressionAttributeValues: {
            ':status': status,
            ':gsi2pk': `JOB_STATUS#${status}`,
          },
        }),
      );
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        return;
      }
      throw err;
    }
  }

  async cancelPendingJobsForOrder(
    ordenId: number,
    type?: ScheduledJobType,
  ): Promise<void> {
    const items = await this.queryAll({
      TableName: this.tableName,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': `ORDER#${ordenId}`,
        ':skPrefix': 'JOB#',
      },
    });

    const jobs = items
      .map(toScheduledJob)
      .filter(
        (job) =>
          job.status === 'pending' && (type === undefined || job.type === type),
      );

    for (const job of jobs) {
      await this.updateJobStatus(job.id, 'cancelled');
    }
  }

  private async queryAll(
    params: ConstructorParameters<typeof QueryCommand>[0],
  ): Promise<Array<Record<string, unknown>>> {
    const collected: Array<Record<string, unknown>> = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const res = (await this.docClient.send(
        new QueryCommand({
          ...params,
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }),
      )) as DynamoDbQueryOutput;

      if (res.Items?.length) {
        collected.push(...res.Items);
      }
      exclusiveStartKey = res.LastEvaluatedKey;
    } while (exclusiveStartKey);

    return collected;
  }
}
