import type { WhatsAppClientInterface } from '../../clients/whatsapp.client.ts';
import {
  MateApiError,
  buildCobroIdempotencyKey,
  esRetiro,
  type MateApiClientInterface,
  type Orden,
} from '../../contracts/mate-api.contract.ts';
import type { StructuredLogger } from '../../core/redaction.ts';
import type { AgentHandleResult } from '../../core/router.ts';
import type { ConversationState, StateStore } from '../../core/state-store.ts';
import type { NormalizedIncomingMessage } from '../../core/whatsapp-types.ts';
import {
  ButtonIds,
  buildWaMeLink,
  formatArs,
  formatOrderSummary,
  type PedidosMinoristasConfig,
} from './machine.ts';

const META_FREE_WINDOW_MS = (23 * 60 + 55) * 60 * 1000;

function hasOpenMetaWindow(
  conv: ConversationState | null,
  nowMs: number,
): boolean {
  if (!conv?.lastCustomerMessageAt) return false;
  const lastMs = Date.parse(conv.lastCustomerMessageAt);
  if (!Number.isFinite(lastMs)) return false;
  const elapsed = nowMs - lastMs;
  return elapsed >= 0 && elapsed < META_FREE_WINDOW_MS;
}

/**
 * Envía un aviso al cliente respetando la ventana gratuita de 24 h de Meta sin abortar
 * la confirmación al administrador si la ventana venció o Meta falla.
 */
async function tryNotifyCustomer(params: {
  customerPhone: string | null;
  conv: ConversationState | null;
  nowMs: number;
  send: (phone: string) => Promise<void>;
}): Promise<{ notified: boolean; warningLine: string }> {
  const { customerPhone, conv, nowMs, send } = params;
  if (!customerPhone) {
    return {
      notified: false,
      warningLine: '\n⚠️ _El pedido no tiene teléfono cargado para avisar automáticamente al cliente._',
    };
  }
  if (conv && !hasOpenMetaWindow(conv, nowMs)) {
    return {
      notified: false,
      warningLine: `\n⚠️ _Ventana gratuita de 24 h de Meta vencida: avisá manualmente al cliente por ${buildWaMeLink(customerPhone)}._`,
    };
  }
  try {
    await send(customerPhone);
    return { notified: true, warningLine: '' };
  } catch {
    return {
      notified: false,
      warningLine: `\n⚠️ _No se pudo notificar automáticamente al cliente (error de WhatsApp API); avisale manualmente por ${buildWaMeLink(customerPhone)}._`,
    };
  }
}

export interface AdminFlowDeps {
  config: PedidosMinoristasConfig;
  mateApi: MateApiClientInterface;
  whatsapp: WhatsAppClientInterface;
  now?: () => Date;
}

export interface AdminMessageContext {
  message: NormalizedIncomingMessage;
  adminPhone: string;
  stateStore: StateStore;
  logger: StructuredLogger;
}

export function canHandleMinoristaAdminMessage(
  message: NormalizedIncomingMessage,
): boolean {
  const buttonId = message.buttonId ?? '';
  if (
    buttonId.startsWith('pay:') ||
    buttonId.startsWith('ship:') ||
    buttonId.startsWith('pickup:') ||
    buttonId.startsWith('handoff:')
  ) {
    return true;
  }
  const text = message.text?.trim() ?? '';
  return /^\/(?:despachado|llego|lleg[oó]|retirado|reactivar)\b/i.test(text);
}

/**
 * Envía al cliente la consulta interactiva de confirmación de entrega (reutilizada por
 * el botón "Ya llegó" del admin y por el timer de respaldo de 2 h).
 */
export async function sendDeliveryConfirmationCheck(params: {
  orden: Orden;
  conv: ConversationState | null;
  deps: AdminFlowDeps;
  stateStore: StateStore;
  nowIso: string;
}): Promise<boolean> {
  const { orden, conv, deps, stateStore, nowIso } = params;
  if (orden.estado !== 'enviado') return false;
  if (conv?.deliveryCheckSentForOrderId === orden.id) return false;

  const customerPhone = conv?.customerPhone ?? orden.cliente_telefono;
  if (!customerPhone) return false;

  await stateStore.cancelPendingJobsForOrder(orden.id, 'delivery_check_2h');

  if (conv) {
    await stateStore.saveConversation({
      ...conv,
      stage: 'awaiting_delivery_confirmation',
      deliveryCheckSentForOrderId: orden.id,
      updatedAt: nowIso,
    });
  }

  await deps.whatsapp.sendInteractiveButtons(
    customerPhone,
    `📦 ¿Ya recibiste tu *Pedido #${orden.id}* de ${deps.config.storeName}? Confirmame si llegó todo bien o avisame si hubo algún problema.`,
    [
      { id: ButtonIds.deliveryOk(orden.id), title: 'Recibí todo bien' },
      { id: ButtonIds.deliveryIssue(orden.id), title: 'Tuve un problema' },
    ],
  );
  return true;
}

export async function handleAdminMessage(
  ctx: AdminMessageContext,
  deps: AdminFlowDeps,
): Promise<AgentHandleResult> {
  const buttonId = ctx.message.buttonId;
  if (buttonId) {
    const approveMatch = buttonId.match(/^pay:approve:(\d+)$/);
    if (approveMatch?.[1]) {
      return handleApprovePayment(Number(approveMatch[1]), ctx, deps);
    }

    const rejectMatch = buttonId.match(/^pay:reject:(\d+)$/);
    if (rejectMatch?.[1]) {
      return handleRejectPayment(Number(rejectMatch[1]), ctx, deps);
    }

    const shipSentMatch = buttonId.match(/^ship:sent:(\d+)$/);
    if (shipSentMatch?.[1]) {
      return handleMarkShipped(Number(shipSentMatch[1]), null, ctx, deps);
    }

    const shipArrivedMatch = buttonId.match(/^ship:arrived:(\d+)$/);
    if (shipArrivedMatch?.[1]) {
      return handleMarkArrived(Number(shipArrivedMatch[1]), ctx, deps);
    }

    const pickupDoneMatch = buttonId.match(/^pickup:done:(\d+)$/);
    if (pickupDoneMatch?.[1]) {
      return handleMarkPickedUp(Number(pickupDoneMatch[1]), ctx, deps);
    }

    const handoffByOrderMatch = buttonId.match(/^handoff:close:(\d+)$/);
    if (handoffByOrderMatch?.[1]) {
      return handleCloseHandoff({ ordenId: Number(handoffByOrderMatch[1]) }, ctx, deps);
    }

    const handoffByPhoneMatch = buttonId.match(/^handoff:close:phone:(\d+)$/);
    if (handoffByPhoneMatch?.[1]) {
      return handleCloseHandoff({ phoneKey: handoffByPhoneMatch[1] }, ctx, deps);
    }
  }

  const text = ctx.message.text?.trim() ?? '';
  const shippedCmd = text.match(/^\/despachado\s+#?(\d+)(?:\s+(.+))?$/i);
  if (shippedCmd?.[1]) {
    const trackingNote = shippedCmd[2]?.trim() || null;
    return handleMarkShipped(Number(shippedCmd[1]), trackingNote, ctx, deps);
  }

  const arrivedCmd = text.match(/^\/lleg[oó]\s+#?(\d+)$/i);
  if (arrivedCmd?.[1]) {
    return handleMarkArrived(Number(arrivedCmd[1]), ctx, deps);
  }

  const pickupCmd = text.match(/^\/retirado\s+#?(\d+)$/i);
  if (pickupCmd?.[1]) {
    return handleMarkPickedUp(Number(pickupCmd[1]), ctx, deps);
  }

  const reactivateCmd = text.match(/^\/reactivar\s+#?(\d+)$/i);
  if (reactivateCmd?.[1]) {
    const rawTarget = reactivateCmd[1];
    if (rawTarget.length >= 10) {
      return handleCloseHandoff({ phoneKey: rawTarget }, ctx, deps);
    }
    return handleCloseHandoff({ ordenId: Number(rawTarget) }, ctx, deps);
  }

  return { handled: false };
}

async function handleApprovePayment(
  ordenId: number,
  ctx: AdminMessageContext,
  deps: AdminFlowDeps,
): Promise<AgentHandleResult> {
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  const orden = await deps.mateApi.obtenerOrden(ordenId);
  const conv = await ctx.stateStore.findConversationByOrderId(ordenId);

  if (orden.estado === 'cancelado') {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `⚠️ El *Pedido #${ordenId}* figura *cancelado*; no se registró ningún cobro.`,
    );
    return { handled: true, action: 'admin_pay_approve_cancelled' };
  }

  if (
    orden.estado === 'para_enviar' ||
    orden.estado === 'enviado' ||
    orden.estado === 'entregado'
  ) {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `ℹ️ El *Pedido #${ordenId}* ya fue aprobado previamente (estado actual: *${orden.estado}*).`,
    );
    return { handled: true, action: 'admin_pay_already_processed' };
  }

  let pendingCashNote = '';
  let currentOrder = orden;

  if (orden.estado === 'registrado' || orden.estado === 'no_resuelto') {
    const paymentRef =
      conv?.pendingReceipt?.extractedReference ??
      conv?.pendingReceipt?.mediaId ??
      `admin-${ordenId}`;
    const idemKey = buildCobroIdempotencyKey(ordenId, paymentRef);
    const montoACobrar =
      typeof orden.saldo === 'number' && orden.saldo > 0 ? orden.saldo : orden.total;

    let cobroResult;
    try {
      cobroResult = await deps.mateApi.registrarCobro(
        {
          orden_id: ordenId,
          monto: montoACobrar,
          medio: 'transferencia',
          referencia: conv?.pendingReceipt?.extractedReference ?? `WA-${ordenId}`,
          notas: 'Cobro por transferencia aprobado por admin vía WhatsApp',
          origen: 'agente_whatsapp',
          permitir_sin_caja_abierta: true,
        },
        idemKey,
      );
    } catch (err) {
      if (
        err instanceof MateApiError &&
        err.isConflict &&
        /sesi[oó]n de caja/i.test(err.message)
      ) {
        await deps.whatsapp.sendText(
          ctx.adminPhone,
          `⚠️ No pude registrar el cobro del *Pedido #${ordenId}* porque la *caja minorista está cerrada* en el panel.\nAbrí la caja minorista y volvé a tocar *Aprobar pago*.`,
        );
        return { handled: true, action: 'admin_pay_blocked_closed_caja' };
      }
      throw err;
    }
    currentOrder = cobroResult.orden;
    if (cobroResult.movimiento.pendiente_imputacion_caja) {
      pendingCashNote =
        '\n_(La caja presencial minorista estaba cerrada: el cobro quedó registrado como pendiente de imputación en caja.)_';
    }
  }

  if (currentOrder.estado === 'pagado') {
    currentOrder = await deps.mateApi.cambiarEstadoOrden(ordenId, {
      estado: 'para_enviar',
    });
  }

  await ctx.stateStore.cancelPendingJobsForOrder(ordenId, 'payment_reminder_24h');

  if (conv) {
    await ctx.stateStore.saveConversation({
      ...conv,
      stage: 'ready_to_ship',
      pendingReceipt: null,
      updatedAt: nowIso,
    });
  }

  const nowMs = Date.parse(nowIso);
  const customerPhone = conv?.customerPhone ?? currentOrder.cliente_telefono;

  if (esRetiro(currentOrder.metodo_envio)) {
    const notify = await tryNotifyCustomer({
      customerPhone,
      conv,
      nowMs,
      send: async (phone) => {
        await deps.whatsapp.sendText(
          phone,
          [
            `✅ ¡Pago confirmado para tu *Pedido #${ordenId}*!`,
            'Ya quedó listo para *Retiro en local*:',
            `• *Dirección:* ${deps.config.pickupDetails.direccion}`,
            `• *Horarios:* ${deps.config.pickupDetails.horarios}`,
            'Avisanos o acercate indicando tu número de pedido.',
          ].join('\n'),
        );
      },
    });

    await deps.whatsapp.sendInteractiveButtons(
      ctx.adminPhone,
      [
        `✅ Pago aprobado y orden *#${ordenId}* pasada a *para_enviar* (Retiro en local).${pendingCashNote}${notify.warningLine}`,
        '',
        formatOrderSummary(currentOrder),
        ...(customerPhone ? [`Contacto cliente: ${buildWaMeLink(customerPhone)}`] : []),
      ].join('\n'),
      [{ id: ButtonIds.markPickedUp(ordenId), title: 'Confirmar retiro' }],
    );
  } else {
    const notify = await tryNotifyCustomer({
      customerPhone,
      conv,
      nowMs,
      send: async (phone) => {
        await deps.whatsapp.sendText(
          phone,
          `✅ ¡Pago confirmado para tu *Pedido #${ordenId}* (${formatArs(currentOrder.total)})! Ya avisamos al equipo para preparar el envío por Uber. Te escribimos apenas salga.`,
        );
      },
    });

    await deps.whatsapp.sendInteractiveButtons(
      ctx.adminPhone,
      [
        `📦 Pago aprobado y orden *#${ordenId}* lista para despachar por Uber Flash (*para_enviar*).${pendingCashNote}${notify.warningLine}`,
        '',
        formatOrderSummary(currentOrder),
        ...(customerPhone ? [`Teléfono cliente: ${buildWaMeLink(customerPhone)}`] : []),
        '',
        `Cuando pidas el Uber, tocá *Despachado* (o respondé \`/despachado ${ordenId} <link_opcional>\`).`,
      ].join('\n'),
      [{ id: ButtonIds.markShipped(ordenId), title: 'Despachado' }],
    );
  }

  return { handled: true, action: 'admin_pay_approved' };
}

async function handleRejectPayment(
  ordenId: number,
  ctx: AdminMessageContext,
  deps: AdminFlowDeps,
): Promise<AgentHandleResult> {
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  const orden = await deps.mateApi.obtenerOrden(ordenId);
  const conv = await ctx.stateStore.findConversationByOrderId(ordenId);

  // Guarda de estado (B-5): no retroceder ni notificar rechazo si la orden ya fue pagada/cerrada
  if (orden.estado !== 'registrado' && orden.estado !== 'no_resuelto') {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `ℹ️ El *Pedido #${ordenId}* ya está en estado *${orden.estado}*; no se puede rechazar comprobante.`,
    );
    return { handled: true, action: 'admin_pay_reject_invalid_state' };
  }

  if (conv) {
    await ctx.stateStore.saveConversation({
      ...conv,
      stage: 'awaiting_payment',
      pendingReceipt: null,
      updatedAt: nowIso,
    });
  }

  const customerPhone = conv?.customerPhone ?? orden.cliente_telefono;
  const notify = await tryNotifyCustomer({
    customerPhone,
    conv,
    nowMs: Date.parse(nowIso),
    send: async (phone) => {
      await deps.whatsapp.sendText(
        phone,
        `⚠️ No pudimos verificar el comprobante enviado para el *Pedido #${ordenId}* (${formatArs(orden.total)}). Por favor revisá que el importe y los datos de la transferencia sean correctos y volvé a enviarnos la imagen o PDF por acá.`,
      );
    },
  });

  await deps.whatsapp.sendText(
    ctx.adminPhone,
    `❌ Comprobante del *Pedido #${ordenId}* rechazado. La orden permanece en estado *${orden.estado}*.${notify.warningLine}`,
  );

  return { handled: true, action: 'admin_pay_rejected' };
}

async function handleMarkShipped(
  ordenId: number,
  trackingNote: string | null,
  ctx: AdminMessageContext,
  deps: AdminFlowDeps,
): Promise<AgentHandleResult> {
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const orden = await deps.mateApi.obtenerOrden(ordenId);
  const conv = await ctx.stateStore.findConversationByOrderId(ordenId);

  if (esRetiro(orden.metodo_envio)) {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `⚠️ El *Pedido #${ordenId}* es *Retiro en local*; usá *Confirmar retiro* en lugar de Despachado.`,
    );
    return { handled: true, action: 'admin_ship_rejected_pickup' };
  }

  if (orden.estado === 'enviado' || orden.estado === 'entregado') {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `ℹ️ El *Pedido #${ordenId}* ya figura en estado *${orden.estado}*.`,
    );
    return { handled: true, action: 'admin_ship_already_sent' };
  }

  if (orden.estado !== 'para_enviar') {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `⚠️ No se puede marcar despachado el *Pedido #${ordenId}* porque está en estado *${orden.estado}* (debe estar en *para_enviar*).`,
    );
    return { handled: true, action: 'admin_ship_invalid_state' };
  }

  const updated = await deps.mateApi.cambiarEstadoOrden(ordenId, {
    estado: 'enviado',
  });

  if (conv) {
    await ctx.stateStore.saveConversation({
      ...conv,
      stage: 'shipped',
      updatedAt: nowIso,
    });
  }

  const checkDelayHours = deps.config.deliveryCheckHours ?? 2;
  const runAt = new Date(now.getTime() + checkDelayHours * 60 * 60 * 1000).toISOString();
  await ctx.stateStore.scheduleJob({
    id: `delivery-check:${ordenId}`,
    type: 'delivery_check_2h',
    ordenId,
    phoneKey: conv?.phoneKey ?? updated.cliente_telefono ?? `order:${ordenId}`,
    runAt,
    status: 'pending',
    createdAt: nowIso,
  });

  const customerPhone = conv?.customerPhone ?? updated.cliente_telefono;
  const notify = await tryNotifyCustomer({
    customerPhone,
    conv,
    nowMs: now.getTime(),
    send: async (phone) => {
      const lines = [
        `🚗 ¡Tu *Pedido #${ordenId}* ya salió en envío!`,
        ...(updated.direccion_envio ? [`Destino: ${updated.direccion_envio}`] : []),
        ...(trackingNote ? [`Seguimiento / detalle: ${trackingNote}`] : []),
        'Cuando te llegue te vamos a escribir por acá para confirmar que esté todo perfecto.',
      ];
      await deps.whatsapp.sendText(phone, lines.join('\n'));
    },
  });

  await deps.whatsapp.sendInteractiveButtons(
    ctx.adminPhone,
    `✅ *Pedido #${ordenId}* marcado como *enviado*. Cuando finalice el viaje de Uber, tocá *Ya llegó* (si no avisás en ${checkDelayHours} h, consultamos automáticamente).${notify.warningLine}`,
    [{ id: ButtonIds.markArrived(ordenId), title: 'Ya llegó' }],
  );

  return { handled: true, action: 'admin_marked_shipped' };
}

async function handleMarkArrived(
  ordenId: number,
  ctx: AdminMessageContext,
  deps: AdminFlowDeps,
): Promise<AgentHandleResult> {
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  const orden = await deps.mateApi.obtenerOrden(ordenId);
  const conv = await ctx.stateStore.findConversationByOrderId(ordenId);

  if (orden.estado === 'entregado') {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `ℹ️ El *Pedido #${ordenId}* ya figura como *entregado*.`,
    );
    return { handled: true, action: 'admin_arrived_already_delivered' };
  }

  if (orden.estado !== 'enviado') {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `⚠️ El *Pedido #${ordenId}* está en estado *${orden.estado}* (debe estar en *enviado* para avisar llegada).`,
    );
    return { handled: true, action: 'admin_arrived_invalid_state' };
  }

  const customerPhone = conv?.customerPhone ?? orden.cliente_telefono;
  if (conv && !hasOpenMetaWindow(conv, Date.parse(nowIso))) {
    await ctx.stateStore.cancelPendingJobsForOrder(ordenId, 'delivery_check_2h');
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `⚠️ La ventana gratuita de 24 h de Meta venció para el *Pedido #${ordenId}*. Contactá al cliente manualmente para confirmar entrega: ${customerPhone ? buildWaMeLink(customerPhone) : '(sin teléfono)'}.`,
    );
    return { handled: true, action: 'admin_delivery_check_window_expired' };
  }

  const sent = await sendDeliveryConfirmationCheck({
    orden,
    conv,
    deps,
    stateStore: ctx.stateStore,
    nowIso,
  });

  await deps.whatsapp.sendText(
    ctx.adminPhone,
    sent
      ? `📨 Enviamos al cliente la consulta de confirmación de entrega del *Pedido #${ordenId}*.`
      : `ℹ️ La consulta de entrega del *Pedido #${ordenId}* ya había sido enviada anteriormente.`,
  );

  return {
    handled: true,
    action: sent ? 'admin_delivery_check_sent' : 'admin_delivery_check_already_sent',
  };
}

async function handleMarkPickedUp(
  ordenId: number,
  ctx: AdminMessageContext,
  deps: AdminFlowDeps,
): Promise<AgentHandleResult> {
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  const orden = await deps.mateApi.obtenerOrden(ordenId);
  const conv = await ctx.stateStore.findConversationByOrderId(ordenId);

  if (!esRetiro(orden.metodo_envio)) {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `⚠️ El *Pedido #${ordenId}* es *Envío a domicilio*; primero debe pasar por *Despachado* (\`enviado\`).`,
    );
    return { handled: true, action: 'admin_pickup_rejected_delivery' };
  }

  if (orden.estado === 'entregado') {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `ℹ️ El *Pedido #${ordenId}* ya figura como *entregado*.`,
    );
    return { handled: true, action: 'admin_pickup_already_delivered' };
  }

  if (orden.estado !== 'para_enviar') {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      `⚠️ No se puede marcar retirado el *Pedido #${ordenId}* porque está en estado *${orden.estado}* (debe estar en *para_enviar*).`,
    );
    return { handled: true, action: 'admin_pickup_invalid_state' };
  }

  await deps.mateApi.cambiarEstadoOrden(ordenId, { estado: 'entregado' });
  await ctx.stateStore.cancelPendingJobsForOrder(ordenId);

  if (conv) {
    await ctx.stateStore.saveConversation({
      ...conv,
      stage: 'completed',
      updatedAt: nowIso,
    });
  }

  const customerPhone = conv?.customerPhone ?? orden.cliente_telefono;
  const notify = await tryNotifyCustomer({
    customerPhone,
    conv,
    nowMs: Date.parse(nowIso),
    send: async (phone) => {
      await deps.whatsapp.sendText(
        phone,
        `🎉 ¡Gracias por retirar tu *Pedido #${ordenId}* en ${deps.config.storeName}! Que disfrutes tus mates.`,
      );
    },
  });

  await deps.whatsapp.sendText(
    ctx.adminPhone,
    `✅ Retiro confirmado: *Pedido #${ordenId}* marcado como *entregado*.${notify.warningLine}`,
  );

  return { handled: true, action: 'admin_marked_picked_up' };
}

async function handleCloseHandoff(
  target: { ordenId?: number; phoneKey?: string },
  ctx: AdminMessageContext,
  deps: AdminFlowDeps,
): Promise<AgentHandleResult> {
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  const conv =
    target.ordenId !== undefined
      ? await ctx.stateStore.findConversationByOrderId(target.ordenId)
      : target.phoneKey !== undefined
        ? await ctx.stateStore.getConversation(target.phoneKey)
        : null;

  if (!conv) {
    await deps.whatsapp.sendText(
      ctx.adminPhone,
      'ℹ️ No encontré una conversación pausada para reactivar con ese identificador.',
    );
    return { handled: true, action: 'admin_handoff_not_found' };
  }

  if (conv.activeOrderId !== null) {
    const claims = await ctx.stateStore.listClaimsByOrder(conv.activeOrderId);
    for (const claim of claims) {
      if (claim.status === 'open') {
        await ctx.stateStore.saveClaim({
          ...claim,
          status: 'resolved',
          resolvedAt: nowIso,
        });
      }
    }
  }

  const clearOrderContext =
    conv.handoffReason === 'telefono_no_coincide' ||
    conv.handoffReason === 'sin_pedido_activo' ||
    conv.handoffReason === 'pedido_mayorista';

  await ctx.stateStore.saveConversation({
    ...conv,
    activeOrderId: clearOrderContext ? null : conv.activeOrderId,
    handoffActive: false,
    handoffReason: null,
    stage: 'idle',
    updatedAt: nowIso,
  });

  const label =
    conv.activeOrderId !== null
      ? `el *Pedido #${conv.activeOrderId}*`
      : 'la conversación del cliente';
  await deps.whatsapp.sendText(
    ctx.adminPhone,
    `✅ Caso cerrado y bot reactivado para ${label}.`,
  );

  return { handled: true, action: 'admin_handoff_closed' };
}
