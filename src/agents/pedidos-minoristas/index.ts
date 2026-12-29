import type { LlmProvider } from '../../clients/llm.client.ts';
import type { WhatsAppClientInterface } from '../../clients/whatsapp.client.ts';
import type { MateApiClientInterface } from '../../contracts/mate-api.contract.ts';
import type { AgentModule } from '../../core/router.ts';
import {
  canHandleMinoristaAdminMessage,
  handleAdminMessage,
} from './admin-flow.ts';
import { handlePrePaymentClientMessage } from './client-flow.ts';
import { AGENT_NAME, type PedidosMinoristasConfig } from './machine.ts';

export interface CreatePedidosMinoristasAgentDeps {
  config: PedidosMinoristasConfig;
  mateApi: MateApiClientInterface;
  whatsapp: WhatsAppClientInterface;
  llm: LlmProvider;
  now?: () => Date;
}

export function createPedidosMinoristasAgent(
  deps: CreatePedidosMinoristasAgentDeps,
): AgentModule {
  return {
    name: AGENT_NAME,
    canHandleClient: () => true,
    async handleClientMessage(ctx) {
      return handlePrePaymentClientMessage(ctx, deps);
    },
    canHandleAdmin(message) {
      return canHandleMinoristaAdminMessage(message);
    },
    async handleAdminMessage(ctx) {
      return handleAdminMessage(ctx, deps);
    },
  };
}
