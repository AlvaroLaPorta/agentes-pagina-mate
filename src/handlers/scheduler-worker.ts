import {
  sendDeliveryConfirmationCheck,
  type AdminFlowDeps,
} from '../agents/pedidos-minoristas/admin-flow.ts';
import { formatArs } from '../agents/pedidos-minoristas/machine.ts';
import { MateApiError } from '../contracts/mate-api.contract.ts';
import type { StructuredLogger } from '../core/redaction.ts';
import type { ScheduledJob, StateStore } from '../core/state-store.ts';

export const META_FREE_WINDOW_MS = (23 * 60 + 55) * 60 * 1000; // 23h55m (margen < 24h)

export interface SchedulerWorkerDeps extends AdminFlowDeps {
  stateStore: StateStore;
  logger: StructuredLogger;
}

export interface SchedulerRunSummary {
  checked: number;
  remindersSent: number;
  deliveryChecksSent: number;
  cancelled: number;
  failed: number;
}

export function isWithinMetaFreeWindow(
  lastCustomerMessageAt: string | null | undefined,
  nowMs: number,
): boolean {
  if (!lastCustomerMessageAt) return false;
  const lastMs = Date.parse(lastCustomerMessageAt);
  if (!Number.isFinite(lastMs)) return false;
  const elapsed = nowMs - lastMs;
  return elapsed >= 0 && elapsed < META_FREE_WINDOW_MS;
}

async function processPaymentReminderJob(
  job: ScheduledJob,
  deps: SchedulerWorkerDeps,
  nowMs: number,
  nowIso: string,
): Promise<'sent' | 'cancelled'> {
  const conv = await deps.stateStore.getConversation(job.phoneKey);
  if (
    !conv ||
    conv.handoffActive ||
    conv.pendingReceipt !== null ||
    conv.reminderSentForOrderId === job.ordenId
  ) {
    await deps.stateStore.updateJobStatus(job.id, 'cancelled');
    return 'cancelled';
  }

  if (!isWithinMetaFreeWindow(conv.lastCustomerMessageAt, nowMs)) {
    await deps.stateStore.updateJobStatus(job.id, 'cancelled');
    deps.logger.info('scheduler.reminder_skipped_outside_meta_window', {
      jobId: job.id,
      ordenId: job.ordenId,
    });
    return 'cancelled';
  }

  const orden = await deps.mateApi.obtenerOrden(job.ordenId);
  if (orden.estado !== 'registrado') {
    await deps.stateStore.updateJobStatus(job.id, 'cancelled');
    return 'cancelled';
  }

  if (orden.vence_at) {
    const venceMs = Date.parse(orden.vence_at);
    if (Number.isFinite(venceMs) && nowMs >= venceMs) {
      await deps.stateStore.updateJobStatus(job.id, 'cancelled');
      return 'cancelled';
    }
  }

  await deps.whatsapp.sendText(
    conv.customerPhone,
    [
      `👋 ¡Hola ${orden.cliente_nombre}! Te recordamos que tu *Pedido #${orden.id}* (${formatArs(orden.total)}) sigue reservado y pendiente de comprobante de transferencia.`,
      `• *Alias:* ${deps.config.bankDetails.alias}`,
      `• *CBU:* ${deps.config.bankDetails.cbu}`,
      'Cuando hagas la transferencia, enviame la foto o PDF por acá. Si preferís cancelarlo, avisame.',
    ].join('\n'),
  );

  await deps.stateStore.saveConversation({
    ...conv,
    reminderSentForOrderId: job.ordenId,
    updatedAt: nowIso,
  });
  await deps.stateStore.updateJobStatus(job.id, 'completed');
  deps.logger.info('scheduler.payment_reminder_sent', {
    jobId: job.id,
    ordenId: job.ordenId,
  });
  return 'sent';
}

async function processDeliveryCheckJob(
  job: ScheduledJob,
  deps: SchedulerWorkerDeps,
  nowMs: number,
  nowIso: string,
): Promise<'sent' | 'cancelled'> {
  const conv = await deps.stateStore.findConversationByOrderId(job.ordenId);
  // Fail-closed: si no existe conversación con ventana 24 h verificada, cancelar sin enviar
  if (
    !conv ||
    conv.handoffActive ||
    conv.deliveryCheckSentForOrderId === job.ordenId ||
    !isWithinMetaFreeWindow(conv.lastCustomerMessageAt, nowMs)
  ) {
    await deps.stateStore.updateJobStatus(job.id, 'cancelled');
    deps.logger.info('scheduler.delivery_check_skipped_window_or_state', {
      jobId: job.id,
      ordenId: job.ordenId,
    });
    return 'cancelled';
  }

  const orden = await deps.mateApi.obtenerOrden(job.ordenId);
  if (orden.estado !== 'enviado') {
    await deps.stateStore.updateJobStatus(job.id, 'cancelled');
    return 'cancelled';
  }

  const sent = await sendDeliveryConfirmationCheck({
    orden,
    conv,
    deps,
    stateStore: deps.stateStore,
    nowIso,
  });

  await deps.stateStore.updateJobStatus(job.id, sent ? 'completed' : 'cancelled');
  if (sent) {
    deps.logger.info('scheduler.delivery_check_sent', {
      jobId: job.id,
      ordenId: job.ordenId,
    });
    return 'sent';
  }
  return 'cancelled';
}

export async function runDueScheduledJobs(
  deps: SchedulerWorkerDeps,
  now = deps.now?.() ?? new Date(),
): Promise<SchedulerRunSummary> {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const dueJobs = await deps.stateStore.listDueJobs(nowIso);

  const summary: SchedulerRunSummary = {
    checked: dueJobs.length,
    remindersSent: 0,
    deliveryChecksSent: 0,
    cancelled: 0,
    failed: 0,
  };

  for (const job of dueJobs) {
    try {
      if (job.type === 'payment_reminder_24h') {
        const outcome = await processPaymentReminderJob(job, deps, nowMs, nowIso);
        if (outcome === 'sent') summary.remindersSent += 1;
        else summary.cancelled += 1;
      } else if (job.type === 'delivery_check_2h') {
        const outcome = await processDeliveryCheckJob(job, deps, nowMs, nowIso);
        if (outcome === 'sent') summary.deliveryChecksSent += 1;
        else summary.cancelled += 1;
      }
    } catch (err) {
      // Errores permanentes (orden inexistente/sin permiso/estado incompatible) se cancelan para evitar poison pills
      if (
        err instanceof MateApiError &&
        (err.isNotFound || err.isForbidden || err.isConflict)
      ) {
        await deps.stateStore.updateJobStatus(job.id, 'cancelled');
        summary.cancelled += 1;
        deps.logger.warn('scheduler.job_cancelled_permanent_error', {
          jobId: job.id,
          ordenId: job.ordenId,
          statusCode: err.statusCode,
        });
        continue;
      }

      summary.failed += 1;
      deps.logger.error('scheduler.job_failed_transient', {
        jobId: job.id,
        ordenId: job.ordenId,
        error: err instanceof Error ? err : new Error('Unknown error'),
      });
    }
  }

  return summary;
}
