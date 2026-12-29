import {
  esRetiro,
  normalizePhoneDigits,
  type Orden,
} from '../../contracts/mate-api.contract.ts';
import type { ConversationState } from '../../core/state-store.ts';

export interface BankTransferDetails {
  alias: string;
  cbu: string;
  titular: string;
  banco?: string;
}

export interface StorePickupDetails {
  direccion: string;
  horarios: string;
}

export interface PedidosMinoristasConfig {
  storeName: string;
  storeUrl: string;
  primaryAdminPhone: string;
  bankDetails: BankTransferDetails;
  pickupDetails: StorePickupDetails;
  paymentReminderHours?: number;
  deliveryCheckHours?: number;
}

export const AGENT_NAME = 'pedidos-minoristas';

export function buildWaMeLink(phone: string): string {
  const digits = normalizePhoneDigits(phone);
  return `https://wa.me/${digits}`;
}

export function formatArs(amount: number): string {
  return `$${Number(amount).toLocaleString('es-AR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Detecta si el mensaje corresponde a un pedido mayorista (formato de Pagina-Web-Mate).
 */
export function isMayoristaMessage(text: string | null | undefined): boolean {
  if (!text) return false;
  return /pedido\s+mayorista/i.test(text);
}

/**
 * Extrae el número de pedido (#123) del mensaje prearmado de la web o texto del cliente.
 */
export function extractOrderIdFromText(text: string | null | undefined): number | null {
  if (!text) return null;
  const match = text.match(/(?:pedido\s+(?:mayorista\s+)?)?#(\d{1,9})\b/i);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function formatOrderSummary(orden: Orden): string {
  const lines: string[] = [
    `*Pedido #${orden.id}* (${orden.cliente_nombre})`,
    ...orden.items.map(
      (item) => `- ${item.cantidad}x ${item.nombre_producto} (${formatArs(item.precio_unitario)})`,
    ),
    `*Total productos:* ${formatArs(orden.total)}`,
  ];

  if (orden.metodo_envio) {
    lines.push(`*Entrega:* ${orden.metodo_envio}`);
  }
  if (!esRetiro(orden.metodo_envio) && orden.direccion_envio) {
    lines.push(`*Dirección:* ${orden.direccion_envio}`);
  }
  if (orden.notas) {
    lines.push(`*Notas:* ${orden.notas}`);
  }
  return lines.join('\n');
}

export function formatPaymentInstructions(
  orden: Orden,
  config: PedidosMinoristasConfig,
): string {
  const lines: string[] = [
    `¡Genial! Para confirmar el pago del *Pedido #${orden.id}* transferí *${formatArs(orden.total)}* a:`,
    `• *Alias:* ${config.bankDetails.alias}`,
    `• *CBU:* ${config.bankDetails.cbu}`,
    `• *Titular:* ${config.bankDetails.titular}`,
  ];
  if (config.bankDetails.banco) {
    lines.push(`• *Banco:* ${config.bankDetails.banco}`);
  }
  if (esRetiro(orden.metodo_envio)) {
    lines.push(
      '',
      'Cuando envíes el comprobante (imagen o PDF) por acá, lo validamos y te confirmamos para retirar en el local.',
    );
  } else {
    lines.push(
      '',
      'Aclaración: este monto corresponde solo a los productos; el costo del envío por Uber se coordina/abona aparte.',
      'Cuando hagas la transferencia, enviame el comprobante (foto o PDF) por este chat.',
    );
  }
  return lines.join('\n');
}

export function createInitialConversation(
  phoneKey: string,
  customerPhone: string,
  nowIso: string,
): ConversationState {
  return {
    phoneKey,
    customerPhone,
    activeAgent: AGENT_NAME,
    activeOrderId: null,
    stage: 'idle',
    handoffActive: false,
    handoffReason: null,
    lastCustomerMessageAt: nowIso,
    reminderSentForOrderId: null,
    deliveryCheckSentForOrderId: null,
    pendingReceipt: null,
    updatedAt: nowIso,
  };
}

export const ButtonIds = {
  confirmOrder: (ordenId: number) => `order:confirm:${ordenId}`,
  cancelOrder: (ordenId: number) => `order:cancel:${ordenId}`,
  handoffOrder: (ordenId: number) => `order:handoff:${ordenId}`,
  approvePayment: (ordenId: number) => `pay:approve:${ordenId}`,
  rejectPayment: (ordenId: number) => `pay:reject:${ordenId}`,
  markShipped: (ordenId: number) => `ship:sent:${ordenId}`,
  markArrived: (ordenId: number) => `ship:arrived:${ordenId}`,
  markPickedUp: (ordenId: number) => `pickup:done:${ordenId}`,
  deliveryOk: (ordenId: number) => `delivery:ok:${ordenId}`,
  deliveryIssue: (ordenId: number) => `delivery:issue:${ordenId}`,
  closeHandoffByOrder: (ordenId: number) => `handoff:close:${ordenId}`,
  closeHandoffByPhone: (phoneKey: string) => `handoff:close:phone:${phoneKey}`,
} as const;
