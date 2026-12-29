import type { LlmProvider } from '../../clients/llm.client.ts';
import type { WhatsAppClientInterface } from '../../clients/whatsapp.client.ts';
import {
  MateApiError,
  esRetiro,
  phonesMatch,
  type MateApiClientInterface,
  type Orden,
} from '../../contracts/mate-api.contract.ts';
import type { AgentContext, AgentHandleResult } from '../../core/router.ts';
import type { ConversationState } from '../../core/state-store.ts';
import {
  AGENT_NAME,
  ButtonIds,
  buildWaMeLink,
  createInitialConversation,
  extractOrderIdFromText,
  formatArs,
  formatOrderSummary,
  formatPaymentInstructions,
  isMayoristaMessage,
  type PedidosMinoristasConfig,
} from './machine.ts';

const SUPPORTED_RECEIPT_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

export interface ClientFlowDeps {
  config: PedidosMinoristasConfig;
  mateApi: MateApiClientInterface;
  whatsapp: WhatsAppClientInterface;
  llm: LlmProvider;
  now?: () => Date;
}

function parseClientButton(
  buttonId: string | null,
): { action: string; ordenId: number } | null {
  if (!buttonId) return null;
  const match = buttonId.match(/^(order:(?:confirm|cancel|handoff)|delivery:(?:ok|issue)):(\d+)$/);
  if (!match?.[1] || !match[2]) return null;
  return { action: match[1], ordenId: Number(match[2]) };
}

async function triggerHandoffToAdmin(
  ctx: AgentContext,
  deps: ClientFlowDeps,
  state: ConversationState,
  params: {
    reason: string;
    clientReply: string;
    adminSummary: string;
    ordenId?: number | null;
  },
): Promise<AgentHandleResult> {
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  const updated: ConversationState = {
    ...state,
    activeAgent: AGENT_NAME,
    activeOrderId: params.ordenId ?? state.activeOrderId,
    stage: 'handoff',
    handoffActive: true,
    handoffReason: params.reason,
    lastCustomerMessageAt: nowIso,
    updatedAt: nowIso,
  };
  await ctx.stateStore.saveConversation(updated);

  await deps.whatsapp.sendText(ctx.message.from, params.clientReply);

  const closeButtonId =
    updated.activeOrderId !== null
      ? ButtonIds.closeHandoffByOrder(updated.activeOrderId)
      : ButtonIds.closeHandoffByPhone(ctx.phoneKey);

  await deps.whatsapp.sendInteractiveButtons(
    deps.config.primaryAdminPhone,
    `${params.adminSummary}\n\nContacto directo: ${buildWaMeLink(ctx.message.from)}`,
    [{ id: closeButtonId, title: 'Cerrar / Reactivar' }],
  );

  return { handled: true, action: `handoff:${params.reason}` };
}

async function resolveMinoristaOrder(
  ctx: AgentContext,
  deps: ClientFlowDeps,
  state: ConversationState,
): Promise<
  | { status: 'found'; orden: Orden }
  | { status: 'mayorista'; ordenId: number | null }
  | { status: 'phone_mismatch'; ordenId: number }
  | { status: 'not_found' }
> {
  if (isMayoristaMessage(ctx.message.text)) {
    return { status: 'mayorista', ordenId: extractOrderIdFromText(ctx.message.text) };
  }

  const parsedButton = parseClientButton(ctx.message.buttonId);
  const explicitOrderId = parsedButton?.ordenId ?? extractOrderIdFromText(ctx.message.text);

  if (explicitOrderId !== null) {
    try {
      const orden = await deps.mateApi.obtenerOrden(explicitOrderId);
      // Control IDOR fail-closed: verificar pertenencia del teléfono antes de revelar datos o tipo
      if (!orden.cliente_telefono || !phonesMatch(orden.cliente_telefono, ctx.message.from)) {
        return { status: 'phone_mismatch', ordenId: orden.id };
      }
      if (orden.tipo_cliente === 'mayorista') {
        return { status: 'mayorista', ordenId: orden.id };
      }
      return { status: 'found', orden };
    } catch (err) {
      if (!(err instanceof MateApiError && (err.isNotFound || err.isForbidden))) {
        throw err;
      }
    }
  }

  if (state.activeOrderId !== null) {
    try {
      const orden = await deps.mateApi.obtenerOrden(state.activeOrderId);
      if (!orden.cliente_telefono || !phonesMatch(orden.cliente_telefono, ctx.message.from)) {
        return { status: 'phone_mismatch', ordenId: orden.id };
      }
      if (orden.tipo_cliente === 'mayorista') {
        return { status: 'mayorista', ordenId: orden.id };
      }
      return { status: 'found', orden };
    } catch (err) {
      if (!(err instanceof MateApiError && (err.isNotFound || err.isForbidden))) {
        throw err;
      }
    }
  }

  // Buscar cualquier orden minorista activa (no terminal) por teléfono para no perder pedidos en curso
  const byPhone = await deps.mateApi.buscarOrdenesMinoristas({
    telefono: ctx.message.from,
    limit: 10,
  });

  const activeOrder = byPhone.ordenes.find(
    (o) => o.estado !== 'cancelado' && o.estado !== 'entregado',
  );
  if (activeOrder) {
    return { status: 'found', orden: activeOrder };
  }

  return { status: 'not_found' };
}

async function sendOrderConfirmationPrompt(
  to: string,
  orden: Orden,
  deps: ClientFlowDeps,
  introLine: string,
): Promise<void> {
  const body = [
    introLine,
    '',
    formatOrderSummary(orden),
    '',
    '¿Confirmás este pedido? Si necesitás corregir la dirección o agregar una nota, escribime antes de confirmar.',
  ].join('\n');

  await deps.whatsapp.sendInteractiveButtons(to, body, [
    { id: ButtonIds.confirmOrder(orden.id), title: 'Confirmar pedido' },
    { id: ButtonIds.cancelOrder(orden.id), title: 'Cancelar pedido' },
  ]);
}

async function schedulePaymentReminderIfEligible(
  ctx: AgentContext,
  deps: ClientFlowDeps,
  orden: Orden,
  now: Date,
): Promise<void> {
  const reminderHours = deps.config.paymentReminderHours ?? 6;
  const maxFreeWindowMs = now.getTime() + 23 * 60 * 60 * 1000;
  let targetMs = now.getTime() + reminderHours * 60 * 60 * 1000;

  if (orden.vence_at) {
    const venceMs = Date.parse(orden.vence_at);
    if (Number.isFinite(venceMs)) {
      const twoHoursBeforeExpiry = venceMs - 2 * 60 * 60 * 1000;
      if (twoHoursBeforeExpiry > now.getTime()) {
        targetMs = Math.min(targetMs, twoHoursBeforeExpiry);
      }
    }
  }

  targetMs = Math.min(targetMs, maxFreeWindowMs);

  await ctx.stateStore.scheduleJob({
    id: `reminder:${orden.id}`,
    type: 'payment_reminder_24h',
    ordenId: orden.id,
    phoneKey: ctx.phoneKey,
    runAt: new Date(targetMs).toISOString(),
    status: 'pending',
    createdAt: now.toISOString(),
  });
}

async function processReceiptAttachment(
  ctx: AgentContext,
  deps: ClientFlowDeps,
  state: ConversationState,
  orden: Orden,
  nowIso: string,
): Promise<AgentHandleResult> {
  const mediaId = ctx.message.mediaId;
  const mimeType = (ctx.message.mediaMimeType ?? '').toLowerCase();

  if (!mediaId || !SUPPORTED_RECEIPT_MIMES.has(mimeType)) {
    await deps.whatsapp.sendText(
      ctx.message.from,
      'Por favor enviá el comprobante como imagen (JPG/PNG) o archivo PDF para poder revisarlo.',
    );
    return { handled: true, action: 'receipt_unsupported_mime' };
  }

  const downloaded = await deps.whatsapp.downloadMedia(mediaId);
  let extracted;
  try {
    extracted = await deps.llm.extractReceipt({
      mediaBuffer: downloaded.buffer,
      mimeType: downloaded.mimeType,
      expectedTotal: orden.total,
      caption: ctx.message.text,
    });
  } catch (err) {
    ctx.logger.warn('client_flow.receipt_extraction_fallback', {
      ordenId: orden.id,
      error: err instanceof Error ? err : new Error('LLM error'),
    });
    extracted = {
      amount: null,
      date: null,
      reference: null,
      senderName: null,
      confidence: 'low' as const,
      amountMismatch: true,
      notes: 'Extracción automática temporalmente no disponible; revisar comprobante manualmente.',
    };
  }

  await ctx.stateStore.cancelPendingJobsForOrder(orden.id, 'payment_reminder_24h');
  await ctx.stateStore.saveConversation({
    ...state,
    activeOrderId: orden.id,
    stage: 'awaiting_admin_payment_review',
    lastCustomerMessageAt: nowIso,
    pendingReceipt: {
      mediaId,
      mimeType: downloaded.mimeType,
      extractedAmount: extracted.amount,
      extractedDate: extracted.date,
      extractedReference: extracted.reference,
      extractedSender: extracted.senderName,
      confidence: extracted.confidence,
      amountMismatch: extracted.amountMismatch,
      receivedAt: nowIso,
    },
    updatedAt: nowIso,
  });

  await deps.whatsapp.sendText(
    ctx.message.from,
    `¡Gracias! Recibimos tu comprobante para el *Pedido #${orden.id}*. Nuestro equipo lo está validando y te confirmamos por acá en cuanto se acredite.`,
  );

  const warnings: string[] = [];
  if (extracted.amountMismatch) {
    const detectedLabel =
      extracted.amount !== null ? formatArs(extracted.amount) : 'no legible';
    warnings.push(
      `⚠️ *ATENCIÓN — Diferencia de monto:* detectado ${detectedLabel} vs esperado ${formatArs(orden.total)}.`,
    );
  }
  if (extracted.confidence === 'low') {
    warnings.push('⚠️ *Confianza baja en lectura automática:* revisar manualmente el comprobante.');
  }

  const adminLines = [
    `💳 *Comprobante recibido — Pedido #${orden.id}*`,
    `Cliente: ${orden.cliente_nombre} (${buildWaMeLink(ctx.message.from)})`,
    `Total esperado: *${formatArs(orden.total)}*`,
    `Monto leído: ${extracted.amount !== null ? formatArs(extracted.amount) : 'no detectado'}`,
    `Fecha: ${extracted.date ?? 'no detectada'}`,
    `Referencia: ${extracted.reference ?? 'no detectada'}`,
    `Titular: ${extracted.senderName ?? 'no detectado'}`,
    `Confianza: ${extracted.confidence}`,
    ...(warnings.length > 0 ? ['', ...warnings] : []),
    ...(extracted.notes ? [`Nota extractor: ${extracted.notes}`] : []),
  ];

  await deps.whatsapp.sendInteractiveButtons(
    deps.config.primaryAdminPhone,
    adminLines.join('\n'),
    [
      { id: ButtonIds.approvePayment(orden.id), title: 'Aprobar pago' },
      { id: ButtonIds.rejectPayment(orden.id), title: 'Rechazar comprobante' },
    ],
  );

  return { handled: true, action: 'receipt_submitted_for_admin_review' };
}

async function completeDeliveryByClient(
  ctx: AgentContext,
  deps: ClientFlowDeps,
  state: ConversationState,
  orden: Orden,
  nowIso: string,
): Promise<AgentHandleResult> {
  await deps.mateApi.cambiarEstadoOrden(orden.id, { estado: 'entregado' });
  await ctx.stateStore.cancelPendingJobsForOrder(orden.id, 'delivery_check_2h');
  await ctx.stateStore.saveConversation({
    ...state,
    activeOrderId: orden.id,
    stage: 'completed',
    lastCustomerMessageAt: nowIso,
    updatedAt: nowIso,
  });

  await deps.whatsapp.sendText(
    ctx.message.from,
    `🎉 ¡Excelente! Marcamos tu *Pedido #${orden.id}* como *entregado*. ¡Muchas gracias por comprar en ${deps.config.storeName}!`,
  );

  await deps.whatsapp.sendText(
    deps.config.primaryAdminPhone,
    `✅ El cliente confirmó recepción del *Pedido #${orden.id}* (${orden.cliente_nombre}). Estado actualizado a *entregado*.`,
  );

  return { handled: true, action: 'delivery_confirmed_by_client' };
}

async function registerDeliveryClaimAndHandoff(
  ctx: AgentContext,
  deps: ClientFlowDeps,
  state: ConversationState,
  orden: Orden,
  nowIso: string,
): Promise<AgentHandleResult> {
  const description =
    ctx.message.text?.trim() ||
    (ctx.message.mediaId
      ? 'Cliente adjuntó foto/archivo de evidencia sin texto.'
      : 'Cliente reportó un problema sin descripción adicional.');

  const claimId = `claim-${orden.id}-${Date.parse(nowIso) || Date.now()}`;
  await ctx.stateStore.saveClaim({
    id: claimId,
    ordenId: orden.id,
    customerPhone: ctx.message.from,
    description,
    mediaId: ctx.message.mediaId ?? null,
    status: 'open',
    createdAt: nowIso,
    resolvedAt: null,
  });

  await ctx.stateStore.cancelPendingJobsForOrder(orden.id, 'delivery_check_2h');

  const evidenceLine = ctx.message.mediaId
    ? `Evidencia adjunta: sí (mediaId: ${ctx.message.mediaId}, tipo: ${ctx.message.mediaMimeType ?? 'desconocido'})`
    : 'Evidencia adjunta: no';

  return triggerHandoffToAdmin(ctx, deps, state, {
    reason: 'reclamo_entrega',
    ordenId: orden.id,
    clientReply: `Registramos tu reclamo para el *Pedido #${orden.id}*. Ya avisamos con prioridad a nuestro equipo para que te contacte y lo resolvamos cuanto antes.`,
    adminSummary: [
      `🚨 *RECLAMO EN ENTREGA — Pedido #${orden.id}*`,
      `ID reclamo: ${claimId}`,
      formatOrderSummary(orden),
      `Detalle reportado: ${description}`,
      evidenceLine,
    ].join('\n'),
  });
}

export async function handlePrePaymentClientMessage(
  ctx: AgentContext,
  deps: ClientFlowDeps,
): Promise<AgentHandleResult> {
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const state =
    ctx.conversation ??
    createInitialConversation(ctx.phoneKey, ctx.message.from, nowIso);

  const resolved = await resolveMinoristaOrder(ctx, deps, state);

  if (resolved.status === 'mayorista') {
    const orderTag = resolved.ordenId ? ` #${resolved.ordenId}` : '';
    return triggerHandoffToAdmin(ctx, deps, state, {
      reason: 'pedido_mayorista',
      ordenId: resolved.ordenId,
      clientReply:
        '¡Hola! Gracias por escribir a Encontrarte Infusiones. Derivamos tu pedido mayorista a un asesor para atenderte personalmente.',
      adminSummary: `⚠️ *Pedido MAYORISTA${orderTag}* recibido por WhatsApp.\nCliente: ${ctx.message.contactName ?? 'Sin nombre'}\nMensaje: ${ctx.message.text ?? '(sin texto)'}`,
    });
  }

  if (resolved.status === 'phone_mismatch') {
    // Crítico (B-1): jamás asociar activeOrderId de un tercero al estado del remitente
    const sanitizedState: ConversationState = { ...state, activeOrderId: null };
    return triggerHandoffToAdmin(ctx, deps, sanitizedState, {
      reason: 'telefono_no_coincide',
      ordenId: null,
      clientReply:
        'Para proteger tus datos, necesitamos que escribas desde el mismo número de teléfono que cargaste en el pedido. Ya avisé a nuestro equipo para ayudarte a verificarlo.',
      adminSummary: `🔒 *Verificación requerida en Pedido #${resolved.ordenId}*: un número distinto al registrado en la orden consultó este pedido.`,
    });
  }

  if (resolved.status === 'not_found') {
    return triggerHandoffToAdmin(ctx, deps, { ...state, activeOrderId: null }, {
      reason: 'sin_pedido_activo',
      ordenId: null,
      clientReply:
        '¡Hola! No encontré un pedido minorista activo asociado a tu número. Ya avisé a nuestro equipo para que te responda a la brevedad.',
      adminSummary: `📩 *Consulta sin pedido minorista activo*\nCliente: ${ctx.message.contactName ?? 'Sin nombre'}\nMensaje: ${ctx.message.text ?? `(${ctx.message.kind})`}`,
    });
  }

  const orden = resolved.orden;

  // Refrescar siempre la ventana de 24 h de Meta ante cualquier mensaje entrante del cliente (B-4)
  const touchedState: ConversationState = {
    ...state,
    activeAgent: AGENT_NAME,
    lastCustomerMessageAt: nowIso,
    updatedAt: nowIso,
  };
  await ctx.stateStore.saveConversation(touchedState);

  // Estados terminales o ya pagados no admiten edición pre-pago
  if (orden.estado === 'cancelado') {
    await deps.whatsapp.sendText(
      ctx.message.from,
      `El Pedido #${orden.id} figura como *cancelado*. Si querés comprar nuevamente podés armar un nuevo pedido en ${deps.config.storeUrl}.`,
    );
    return { handled: true, action: 'order_already_cancelled' };
  }

  if (orden.estado === 'entregado') {
    await deps.whatsapp.sendText(
      ctx.message.from,
      `El Pedido #${orden.id} ya figura como *entregado*. ¡Gracias por elegir ${deps.config.storeName}!`,
    );
    return { handled: true, action: 'order_already_delivered' };
  }

  // Captura de detalle y foto opcional del reclamo → persiste reclamo, pausa bot y alerta al admin (AC-9)
  if (state.stage === 'awaiting_claim_details' && state.activeOrderId === orden.id) {
    return registerDeliveryClaimAndHandoff(ctx, deps, state, orden, nowIso);
  }

  // Confirmación de entrega o inicio de reclamo cuando la orden está en 'enviado' (AC-8, AC-9)
  if (orden.estado === 'enviado') {
    const parsedDeliveryBtn = parseClientButton(ctx.message.buttonId);
    if (parsedDeliveryBtn?.action === 'delivery:ok') {
      return completeDeliveryByClient(ctx, deps, state, orden, nowIso);
    }
    if (parsedDeliveryBtn?.action === 'delivery:issue') {
      await ctx.stateStore.saveConversation({
        ...state,
        activeOrderId: orden.id,
        stage: 'awaiting_claim_details',
        lastCustomerMessageAt: nowIso,
        updatedAt: nowIso,
      });
      await deps.whatsapp.sendText(
        ctx.message.from,
        `Lamentamos el inconveniente con tu *Pedido #${orden.id}*. Contame qué pasó y, si podés, enviame una foto así lo revisamos de inmediato con nuestro equipo.`,
      );
      return { handled: true, action: 'delivery_issue_prompted' };
    }

    if (
      state.stage === 'awaiting_delivery_confirmation' ||
      state.stage === 'shipped'
    ) {
      const intentDelivery = await deps.llm.classifyClientIntent({
        stage: 'awaiting_delivery_confirmation',
        text: ctx.message.text ?? '',
        metodoEnvio: orden.metodo_envio,
      });

      if (intentDelivery.intent === 'delivery_ok') {
        return completeDeliveryByClient(ctx, deps, state, orden, nowIso);
      }

      if (intentDelivery.intent === 'delivery_issue') {
        await ctx.stateStore.saveConversation({
          ...state,
          activeOrderId: orden.id,
          stage: 'awaiting_claim_details',
          lastCustomerMessageAt: nowIso,
          updatedAt: nowIso,
        });
        await deps.whatsapp.sendText(
          ctx.message.from,
          `Lamentamos el inconveniente con tu *Pedido #${orden.id}*. Contame qué pasó y, si podés, enviame una foto así lo revisamos de inmediato con nuestro equipo.`,
        );
        return { handled: true, action: 'delivery_issue_prompted' };
      }
    }

    await deps.whatsapp.sendInteractiveButtons(
      ctx.message.from,
      `Tu *Pedido #${orden.id}* está en camino (*enviado*). Cuando lo recibas, confirmame por acá:`,
      [
        { id: ButtonIds.deliveryOk(orden.id), title: 'Recibí todo bien' },
        { id: ButtonIds.deliveryIssue(orden.id), title: 'Tuve un problema' },
      ],
    );
    return { handled: true, action: 'order_shipped_prompt' };
  }

  if (orden.estado !== 'registrado' && orden.estado !== 'no_resuelto') {
    await deps.whatsapp.sendText(
      ctx.message.from,
      `Tu Pedido #${orden.id} actualmente está en estado *${orden.estado}*. Te avisaremos por acá ante el próximo avance.`,
    );
    return { handled: true, action: 'order_status_info' };
  }

  // Etapa de espera de revisión del comprobante por el admin: jamás aprueba por texto del cliente (AC-11)
  if (state.stage === 'awaiting_admin_payment_review' && state.activeOrderId === orden.id) {
    if (ctx.message.kind === 'image' || ctx.message.kind === 'document') {
      return processReceiptAttachment(ctx, deps, state, orden, nowIso);
    }
    await deps.whatsapp.sendText(
      ctx.message.from,
      `Tu comprobante del *Pedido #${orden.id}* ya fue recibido y está siendo revisado por nuestro equipo. Te avisamos por acá apenas quede confirmado.`,
    );
    return { handled: true, action: 'payment_under_review_wait' };
  }

  // Etapa esperando comprobante de transferencia (AC-5)
  if (state.stage === 'awaiting_payment' && state.activeOrderId === orden.id) {
    if (ctx.message.kind === 'image' || ctx.message.kind === 'document') {
      return processReceiptAttachment(ctx, deps, state, orden, nowIso);
    }

    const parsedPayBtn = parseClientButton(ctx.message.buttonId);
    if (parsedPayBtn?.action === 'order:cancel') {
      await deps.mateApi.cambiarEstadoOrden(orden.id, {
        estado: 'cancelado',
        motivo: 'Cancelado por el cliente antes de enviar comprobante',
      });
      await ctx.stateStore.cancelPendingJobsForOrder(orden.id);
      await ctx.stateStore.saveConversation({
        ...state,
        activeOrderId: orden.id,
        stage: 'completed',
        lastCustomerMessageAt: nowIso,
        updatedAt: nowIso,
      });
      await deps.whatsapp.sendText(
        ctx.message.from,
        `Listo, cancelamos tu *Pedido #${orden.id}* y liberamos el stock reservado.`,
      );
      return { handled: true, action: 'order_cancelled' };
    }

    const intentInPay = await deps.llm.classifyClientIntent({
      stage: state.stage,
      text: ctx.message.text ?? '',
      metodoEnvio: orden.metodo_envio,
    });

    if (intentInPay.intent === 'cancel_order') {
      const rawReason = intentInPay.cancelReason?.trim() ?? '';
      const motivo =
        rawReason.length >= 3
          ? rawReason.slice(0, 500)
          : 'Cancelado por el cliente vía WhatsApp';
      await deps.mateApi.cambiarEstadoOrden(orden.id, {
        estado: 'cancelado',
        motivo,
      });
      await ctx.stateStore.cancelPendingJobsForOrder(orden.id);
      await ctx.stateStore.saveConversation({
        ...state,
        activeOrderId: orden.id,
        stage: 'completed',
        lastCustomerMessageAt: nowIso,
        updatedAt: nowIso,
      });
      await deps.whatsapp.sendText(
        ctx.message.from,
        `Listo, cancelamos tu *Pedido #${orden.id}* y liberamos el stock reservado.`,
      );
      return { handled: true, action: 'order_cancelled' };
    }

    if (intentInPay.intent === 'ask_payment_info') {
      await deps.whatsapp.sendText(
        ctx.message.from,
        formatPaymentInstructions(orden, deps.config),
      );
      return { handled: true, action: 'payment_info_resent' };
    }

    // Cualquier otro texto (incluido intento de prompt injection) solo solicita el comprobante
    await deps.whatsapp.sendText(
      ctx.message.from,
      `Para continuar con tu *Pedido #${orden.id}*, enviame la foto o el PDF del comprobante de transferencia por ${formatArs(orden.total)}. Si necesitás volver a ver el alias/CBU escribime "datos de pago".`,
    );
    return { handled: true, action: 'awaiting_receipt_reminder' };
  }

  // Primera interacción sobre este pedido o cambio a una orden nueva → mostrar resumen y pedir confirmación
  const isNewOrderContext =
    state.activeOrderId !== orden.id || state.stage === 'idle';
  if (isNewOrderContext) {
    const nextState: ConversationState = {
      ...state,
      activeAgent: AGENT_NAME,
      activeOrderId: orden.id,
      stage: 'awaiting_confirmation',
      pendingReceipt: null,
      lastCustomerMessageAt: nowIso,
      updatedAt: nowIso,
    };
    await ctx.stateStore.saveConversation(nextState);
    await sendOrderConfirmationPrompt(
      ctx.message.from,
      orden,
      deps,
      `¡Hola ${orden.cliente_nombre}! Recibimos tu pedido en ${deps.config.storeName}.`,
    );
    return { handled: true, action: 'order_summary_sent' };
  }

  // Acciones en etapa awaiting_confirmation
  const parsedButton = parseClientButton(ctx.message.buttonId);
  if (parsedButton?.action === 'order:handoff') {
    return triggerHandoffToAdmin(ctx, deps, state, {
      reason: 'solicitud_cliente_cambios',
      ordenId: orden.id,
      clientReply:
        'Listo, ya avisé a nuestro equipo para que te ayude personalmente con tu pedido.',
      adminSummary: `🙋 *Cliente solicita ayuda humana* en *Pedido #${orden.id}* (${orden.cliente_nombre}).`,
    });
  }

  if (parsedButton?.action === 'order:confirm') {
    const nextState: ConversationState = {
      ...state,
      activeOrderId: orden.id,
      stage: 'awaiting_payment',
      lastCustomerMessageAt: nowIso,
      updatedAt: nowIso,
    };
    await ctx.stateStore.saveConversation(nextState);
    await schedulePaymentReminderIfEligible(ctx, deps, orden, now);
    await deps.whatsapp.sendText(
      ctx.message.from,
      formatPaymentInstructions(orden, deps.config),
    );
    return { handled: true, action: 'order_confirmed_awaiting_payment' };
  }

  if (parsedButton?.action === 'order:cancel') {
    await deps.mateApi.cambiarEstadoOrden(orden.id, {
      estado: 'cancelado',
      motivo: 'Cancelado por el cliente vía WhatsApp',
    });
    await ctx.stateStore.cancelPendingJobsForOrder(orden.id);
    await ctx.stateStore.saveConversation({
      ...state,
      activeOrderId: orden.id,
      stage: 'completed',
      lastCustomerMessageAt: nowIso,
      updatedAt: nowIso,
    });
    await deps.whatsapp.sendText(
      ctx.message.from,
      `Listo, cancelamos tu *Pedido #${orden.id}* y liberamos el stock reservado. Cuando quieras podés armar otro pedido en ${deps.config.storeUrl}.`,
    );
    return { handled: true, action: 'order_cancelled' };
  }

  // Clasificación con LLM para lenguaje natural del cliente (nunca muta cobros ni estados críticos por sí solo)
  let intentResult;
  try {
    intentResult = await deps.llm.classifyClientIntent({
      stage: state.stage,
      text: ctx.message.text ?? '',
      metodoEnvio: orden.metodo_envio,
    });
  } catch (err) {
    ctx.logger.warn('client_flow.intent_classification_fallback', {
      ordenId: orden.id,
      error: err instanceof Error ? err : new Error('LLM error'),
    });
    intentResult = {
      intent: 'other' as const,
      newAddress: null,
      newNotes: null,
      cancelReason: null,
      claimSummary: null,
      confidence: 'low' as const,
    };
  }

  if (intentResult.intent === 'confirm_order') {
    await ctx.stateStore.saveConversation({
      ...state,
      activeOrderId: orden.id,
      stage: 'awaiting_payment',
      lastCustomerMessageAt: nowIso,
      updatedAt: nowIso,
    });
    await schedulePaymentReminderIfEligible(ctx, deps, orden, now);
    await deps.whatsapp.sendText(
      ctx.message.from,
      formatPaymentInstructions(orden, deps.config),
    );
    return { handled: true, action: 'order_confirmed_awaiting_payment' };
  }

  if (intentResult.intent === 'cancel_order') {
    const rawReason = intentResult.cancelReason?.trim() ?? '';
    const motivo =
      rawReason.length >= 3
        ? rawReason.slice(0, 500)
        : 'Cancelado por el cliente vía WhatsApp';
    await deps.mateApi.cambiarEstadoOrden(orden.id, {
      estado: 'cancelado',
      motivo,
    });
    await ctx.stateStore.cancelPendingJobsForOrder(orden.id);
    await ctx.stateStore.saveConversation({
      ...state,
      activeOrderId: orden.id,
      stage: 'completed',
      lastCustomerMessageAt: nowIso,
      updatedAt: nowIso,
    });
    await deps.whatsapp.sendText(
      ctx.message.from,
      `Listo, cancelamos tu *Pedido #${orden.id}* y liberamos el stock reservado. Cuando quieras podés volver a comprar en ${deps.config.storeUrl}.`,
    );
    return { handled: true, action: 'order_cancelled' };
  }

  if (intentResult.intent === 'edit_address') {
    if (orden.estado !== 'registrado') {
      await deps.whatsapp.sendText(
        ctx.message.from,
        `El *Pedido #${orden.id}* ya superó el plazo inicial de edición de dirección (estado *${orden.estado}*). Podés confirmarlo para pagar, cancelarlo o escribirle a nuestro equipo.`,
      );
      return { handled: true, action: 'edit_address_rejected_state' };
    }
    if (esRetiro(orden.metodo_envio)) {
      await deps.whatsapp.sendText(
        ctx.message.from,
        `Tu *Pedido #${orden.id}* está configurado como *Retiro en local*, por lo que no lleva dirección de envío.`,
      );
      return { handled: true, action: 'edit_address_rejected_pickup' };
    }
    if (!intentResult.newAddress) {
      await deps.whatsapp.sendText(
        ctx.message.from,
        'Decime la nueva dirección completa (calle, altura, piso/depto y localidad) así la actualizo.',
      );
      return { handled: true, action: 'edit_address_requested' };
    }
    let updatedOrder: Orden;
    try {
      updatedOrder = await deps.mateApi.actualizarContactoOrden(orden.id, {
        direccion_envio: intentResult.newAddress,
      });
    } catch (err) {
      if (err instanceof MateApiError && err.isNotFound) {
        return triggerHandoffToAdmin(ctx, deps, state, {
          reason: 'contact_edit_manual',
          ordenId: orden.id,
          clientReply: `Tomé tu cambio de dirección para el *Pedido #${orden.id}* ("${intentResult.newAddress}") y se lo pasé a nuestro equipo para actualizarlo antes del envío.`,
          adminSummary: `✏️ *Solicitud de cambio de dirección — Pedido #${orden.id}*\n• Cliente: ${orden.cliente_nombre}\n• Nueva dirección solicitada: ${intentResult.newAddress}`,
        });
      }
      throw err;
    }
    await ctx.stateStore.saveConversation({
      ...state,
      activeOrderId: orden.id,
      stage: 'awaiting_confirmation',
      lastCustomerMessageAt: nowIso,
      updatedAt: nowIso,
    });
    await sendOrderConfirmationPrompt(
      ctx.message.from,
      updatedOrder,
      deps,
      'Actualicé la dirección de envío de tu pedido:',
    );
    return { handled: true, action: 'address_updated' };
  }

  if (intentResult.intent === 'edit_notes') {
    if (orden.estado !== 'registrado') {
      await deps.whatsapp.sendText(
        ctx.message.from,
        `El *Pedido #${orden.id}* ya no admite edición de notas en estado *${orden.estado}*. Podés confirmarlo para pagar o cancelarlo.`,
      );
      return { handled: true, action: 'edit_notes_rejected_state' };
    }
    if (!intentResult.newNotes) {
      await deps.whatsapp.sendText(
        ctx.message.from,
        'Contame qué nota o aclaración querés agregar para el envío o entrega.',
      );
      return { handled: true, action: 'edit_notes_requested' };
    }
    let updatedOrder: Orden;
    try {
      updatedOrder = await deps.mateApi.actualizarContactoOrden(orden.id, {
        notas: intentResult.newNotes,
      });
    } catch (err) {
      if (err instanceof MateApiError && err.isNotFound) {
        return triggerHandoffToAdmin(ctx, deps, state, {
          reason: 'contact_edit_manual',
          ordenId: orden.id,
          clientReply: `Tomé tu aclaración para el *Pedido #${orden.id}* ("${intentResult.newNotes}") y se la pasé a nuestro equipo para tenerla en cuenta en el envío.`,
          adminSummary: `✏️ *Aclaración / nota solicitada — Pedido #${orden.id}*\n• Cliente: ${orden.cliente_nombre}\n• Nota: ${intentResult.newNotes}`,
        });
      }
      throw err;
    }
    await ctx.stateStore.saveConversation({
      ...state,
      activeOrderId: orden.id,
      stage: 'awaiting_confirmation',
      lastCustomerMessageAt: nowIso,
      updatedAt: nowIso,
    });
    await sendOrderConfirmationPrompt(
      ctx.message.from,
      updatedOrder,
      deps,
      'Agregué tu aclaración al pedido:',
    );
    return { handled: true, action: 'notes_updated' };
  }

  if (intentResult.intent === 'edit_items_request') {
    await deps.whatsapp.sendInteractiveButtons(
      ctx.message.from,
      `Para cuidar el stock y los precios, desde WhatsApp no podemos modificar productos ni cantidades del *Pedido #${orden.id}*. Podés cancelarlo y armar uno nuevo en ${deps.config.storeUrl}, o pedir hablar con nuestro equipo.`,
      [
        { id: ButtonIds.cancelOrder(orden.id), title: 'Cancelar pedido' },
        { id: ButtonIds.handoffOrder(orden.id), title: 'Hablar con admin' },
      ],
    );
    return { handled: true, action: 'edit_items_guided' };
  }

  // Fallback amable dentro de awaiting_confirmation
  await sendOrderConfirmationPrompt(
    ctx.message.from,
    orden,
    deps,
    'Para avanzar con tu pedido, elegí una opción o escribime si querés corregir dirección/notas:',
  );
  return { handled: true, action: 'reprompt_confirmation' };
}
