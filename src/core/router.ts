import { normalizePhoneDigits, phonesMatch } from '../contracts/mate-api.contract.ts';
import { pseudonymizePhone, type StructuredLogger } from './redaction.ts';
import type { ConversationState, StateStore } from './state-store.ts';
import type { NormalizedIncomingMessage } from './whatsapp-types.ts';

const ADMIN_BUTTON_PREFIXES = ['pay:', 'ship:', 'pickup:', 'handoff:'] as const;

export function isAdminButtonId(buttonId: string | null | undefined): boolean {
  if (!buttonId) return false;
  return ADMIN_BUTTON_PREFIXES.some((prefix) => buttonId.startsWith(prefix));
}

export function isAdminPhone(
  phone: string | null | undefined,
  adminPhones: readonly string[],
): boolean {
  if (!phone || adminPhones.length === 0) return false;
  return adminPhones.some((allowed) => phonesMatch(phone, allowed));
}

export interface AgentContext {
  message: NormalizedIncomingMessage;
  phoneKey: string;
  conversation: ConversationState | null;
  stateStore: StateStore;
  logger: StructuredLogger;
}

export interface AgentHandleResult {
  handled: boolean;
  action?: string;
}

export interface AgentModule {
  readonly name: string;
  canHandleClient(ctx: AgentContext): boolean | Promise<boolean>;
  handleClientMessage(ctx: AgentContext): Promise<AgentHandleResult>;
  canHandleAdmin?(message: NormalizedIncomingMessage): boolean;
  handleAdminMessage?(ctx: {
    message: NormalizedIncomingMessage;
    adminPhone: string;
    stateStore: StateStore;
    logger: StructuredLogger;
  }): Promise<AgentHandleResult>;
}

export type RouteOutcomeStatus =
  | 'routed_admin'
  | 'routed_client'
  | 'paused_handoff'
  | 'rejected_unauthorized_admin_action'
  | 'unhandled';

export interface RouteOutcome {
  status: RouteOutcomeStatus;
  agentName?: string;
  action?: string;
}

export interface MessageRouterOptions {
  adminPhones: readonly string[];
  agents: readonly AgentModule[];
  stateStore: StateStore;
  logger: StructuredLogger;
  onUnhandledClientMessage?: (ctx: AgentContext) => Promise<void>;
}

export class MessageRouter {
  private readonly adminPhones: readonly string[];
  private readonly agents: readonly AgentModule[];
  private readonly stateStore: StateStore;
  private readonly logger: StructuredLogger;
  private readonly onUnhandledClientMessage?: (ctx: AgentContext) => Promise<void>;

  constructor(options: MessageRouterOptions) {
    this.adminPhones = options.adminPhones;
    this.agents = options.agents;
    this.stateStore = options.stateStore;
    this.logger = options.logger;
    this.onUnhandledClientMessage = options.onUnhandledClientMessage;
  }

  async route(message: NormalizedIncomingMessage): Promise<RouteOutcome> {
    const phoneKey = normalizePhoneDigits(message.from);
    const senderRef = pseudonymizePhone(message.from);
    const senderIsAdmin = isAdminPhone(message.from, this.adminPhones);

    // Control de autorización: ningún número fuera de la allowlist puede ejecutar acciones de admin.
    if (!senderIsAdmin && isAdminButtonId(message.buttonId)) {
      this.logger.warn('router.admin_action_rejected', {
        wamid: message.wamid,
        senderRef,
        buttonId: message.buttonId,
      });
      return { status: 'rejected_unauthorized_admin_action' };
    }

    if (senderIsAdmin) {
      for (const agent of this.agents) {
        if (!agent.handleAdminMessage) continue;
        if (agent.canHandleAdmin && !agent.canHandleAdmin(message)) continue;
        const result = await agent.handleAdminMessage({
          message,
          adminPhone: message.from,
          stateStore: this.stateStore,
          logger: this.logger,
        });
        if (result.handled) {
          this.logger.info('router.admin_routed', {
            wamid: message.wamid,
            senderRef,
            agent: agent.name,
            action: result.action ?? 'admin_message',
          });
          return {
            status: 'routed_admin',
            agentName: agent.name,
            action: result.action,
          };
        }
      }
      this.logger.info('router.admin_unhandled', {
        wamid: message.wamid,
        senderRef,
      });
      return { status: 'unhandled' };
    }

    const conversation = await this.stateStore.getConversation(phoneKey);
    if (conversation?.handoffActive) {
      this.logger.info('router.handoff_silenced', {
        wamid: message.wamid,
        senderRef,
        activeOrderId: conversation.activeOrderId,
      });
      return { status: 'paused_handoff', agentName: conversation.activeAgent ?? undefined };
    }

    const ctx: AgentContext = {
      message,
      phoneKey,
      conversation,
      stateStore: this.stateStore,
      logger: this.logger,
    };

    for (const agent of this.agents) {
      const canHandle = await agent.canHandleClient(ctx);
      if (!canHandle) continue;
      const result = await agent.handleClientMessage(ctx);
      if (result.handled) {
        this.logger.info('router.client_routed', {
          wamid: message.wamid,
          senderRef,
          agent: agent.name,
          action: result.action ?? 'client_message',
        });
        return {
          status: 'routed_client',
          agentName: agent.name,
          action: result.action,
        };
      }
    }

    if (this.onUnhandledClientMessage) {
      await this.onUnhandledClientMessage(ctx);
    }

    this.logger.info('router.client_unhandled', {
      wamid: message.wamid,
      senderRef,
      kind: message.kind,
    });
    return { status: 'unhandled' };
  }
}
