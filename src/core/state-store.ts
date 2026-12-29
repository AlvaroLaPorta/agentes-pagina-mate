export type ConversationStage =
  | 'idle'
  | 'awaiting_confirmation'
  | 'awaiting_payment'
  | 'awaiting_admin_payment_review'
  | 'ready_to_ship'
  | 'shipped'
  | 'awaiting_delivery_confirmation'
  | 'awaiting_claim_details'
  | 'handoff'
  | 'completed';

export interface PendingReceiptData {
  mediaId: string;
  mimeType: string;
  extractedAmount: number | null;
  extractedDate: string | null;
  extractedReference: string | null;
  extractedSender: string | null;
  confidence: 'high' | 'medium' | 'low';
  amountMismatch: boolean;
  receivedAt: string;
}

export interface ConversationState {
  phoneKey: string;
  customerPhone: string;
  activeAgent: string | null;
  activeOrderId: number | null;
  stage: ConversationStage;
  handoffActive: boolean;
  handoffReason: string | null;
  lastCustomerMessageAt: string | null;
  reminderSentForOrderId: number | null;
  deliveryCheckSentForOrderId: number | null;
  pendingReceipt: PendingReceiptData | null;
  updatedAt: string;
}

export interface OrderClaimRecord {
  id: string;
  ordenId: number;
  customerPhone: string;
  description: string;
  mediaId: string | null;
  status: 'open' | 'resolved';
  createdAt: string;
  resolvedAt: string | null;
}

export type ScheduledJobType = 'payment_reminder_24h' | 'delivery_check_2h';

export interface ScheduledJob {
  id: string;
  type: ScheduledJobType;
  ordenId: number;
  phoneKey: string;
  runAt: string;
  status: 'pending' | 'completed' | 'cancelled';
  createdAt: string;
}

export interface StateStore {
  /**
   * Reserva de forma atómica un wamid de Meta.
   * Devuelve true si es nuevo y se adquirió; false si ya fue procesado (duplicado).
   */
  tryAcquireMessageId(wamid: string, ttlSeconds?: number): Promise<boolean>;

  /**
   * Libera un wamid si el procesamiento falló con error transitorio para permitir reintento de Meta.
   */
  releaseMessageId(wamid: string): Promise<void>;

  getConversation(phoneKey: string): Promise<ConversationState | null>;
  saveConversation(state: ConversationState): Promise<void>;
  findConversationByOrderId(ordenId: number): Promise<ConversationState | null>;

  saveClaim(claim: OrderClaimRecord): Promise<void>;
  listClaimsByOrder(ordenId: number): Promise<OrderClaimRecord[]>;

  scheduleJob(job: ScheduledJob): Promise<void>;
  listDueJobs(nowIso: string): Promise<ScheduledJob[]>;
  updateJobStatus(jobId: string, status: ScheduledJob['status']): Promise<void>;
  cancelPendingJobsForOrder(ordenId: number, type?: ScheduledJobType): Promise<void>;
}

export class InMemoryStateStore implements StateStore {
  private readonly seenMessages = new Map<string, number>();
  private readonly conversations = new Map<string, ConversationState>();
  private readonly claims = new Map<string, OrderClaimRecord>();
  private readonly jobs = new Map<string, ScheduledJob>();

  async tryAcquireMessageId(wamid: string, ttlSeconds = 86_400): Promise<boolean> {
    const now = Date.now();
    const existingExpiry = this.seenMessages.get(wamid);
    if (existingExpiry !== undefined && existingExpiry > now) {
      return false;
    }
    this.seenMessages.set(wamid, now + ttlSeconds * 1000);
    return true;
  }

  async releaseMessageId(wamid: string): Promise<void> {
    this.seenMessages.delete(wamid);
  }

  async getConversation(phoneKey: string): Promise<ConversationState | null> {
    const found = this.conversations.get(phoneKey);
    return found ? structuredClone(found) : null;
  }

  async saveConversation(state: ConversationState): Promise<void> {
    this.conversations.set(state.phoneKey, structuredClone(state));
  }

  async findConversationByOrderId(ordenId: number): Promise<ConversationState | null> {
    for (const state of this.conversations.values()) {
      if (state.activeOrderId === ordenId) {
        return structuredClone(state);
      }
    }
    return null;
  }

  async saveClaim(claim: OrderClaimRecord): Promise<void> {
    this.claims.set(claim.id, structuredClone(claim));
  }

  async listClaimsByOrder(ordenId: number): Promise<OrderClaimRecord[]> {
    return Array.from(this.claims.values())
      .filter((c) => c.ordenId === ordenId)
      .map((c) => structuredClone(c));
  }

  async scheduleJob(job: ScheduledJob): Promise<void> {
    this.jobs.set(job.id, structuredClone(job));
  }

  async listDueJobs(nowIso: string): Promise<ScheduledJob[]> {
    const nowMs = Date.parse(nowIso);
    return Array.from(this.jobs.values())
      .filter((j) => j.status === 'pending' && Date.parse(j.runAt) <= nowMs)
      .map((j) => structuredClone(j));
  }

  async updateJobStatus(jobId: string, status: ScheduledJob['status']): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) {
      job.status = status;
    }
  }

  async cancelPendingJobsForOrder(
    ordenId: number,
    type?: ScheduledJobType,
  ): Promise<void> {
    for (const job of this.jobs.values()) {
      if (
        job.ordenId === ordenId &&
        job.status === 'pending' &&
        (type === undefined || job.type === type)
      ) {
        job.status = 'cancelled';
      }
    }
  }
}

/**
 * Claves single-table + GSIs alineados con `infra/aws/template.yaml` (GSI1 por orden, GSI2 por jobs).
 */
export const DynamoDbKeys = {
  dedup: (wamid: string) => ({ PK: `DEDUP#${wamid}`, SK: 'META' }),
  conversation: (phoneKey: string, activeOrderId: number | null = null) => ({
    PK: `CONV#${phoneKey}`,
    SK: 'STATE',
    ...(activeOrderId !== null
      ? { GSI1PK: `ORDER#${activeOrderId}`, GSI1SK: `CONV#${phoneKey}` }
      : {}),
  }),
  claim: (ordenId: number, claimId: string) => ({
    PK: `ORDER#${ordenId}`,
    SK: `CLAIM#${claimId}`,
  }),
  job: (job: Pick<ScheduledJob, 'id' | 'ordenId' | 'status' | 'runAt'>) => ({
    PK: `JOB#${job.id}`,
    SK: 'SCHED',
    GSI1PK: `ORDER#${job.ordenId}`,
    GSI1SK: `JOB#${job.id}`,
    GSI2PK: `JOB_STATUS#${job.status}`,
    GSI2SK: `${job.runAt}#${job.id}`,
  }),
} as const;
