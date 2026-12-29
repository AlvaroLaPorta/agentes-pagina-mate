import { createHash, timingSafeEqual } from 'node:crypto';

export const SERVICE_TOKEN_HEADER = 'x-service-token';
export const SERVICE_CLIENT_HEADER = 'x-service-client';
export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
export const DEFAULT_SERVICE_CLIENT = 'agente-pedidos-minoristas';

export const ORDEN_ESTADOS = [
  'registrado',
  'no_resuelto',
  'pagado',
  'para_enviar',
  'enviado',
  'entregado',
  'cancelado',
] as const;

export type OrdenEstado = (typeof ORDEN_ESTADOS)[number];

export const ESTADOS_MANUALES = [
  'para_enviar',
  'enviado',
  'entregado',
  'cancelado',
] as const;

export type EstadoManual = (typeof ESTADOS_MANUALES)[number];

export const MEDIOS_PAGO = [
  'efectivo',
  'transferencia',
  'mercadopago',
  'tarjeta',
  'cheque',
  'otro',
] as const;

export type MedioPago = (typeof MEDIOS_PAGO)[number];

export const TIPOS_CLIENTE = ['minorista', 'mayorista'] as const;
export type TipoCliente = (typeof TIPOS_CLIENTE)[number];

export const CANALES_ORDEN = ['web', 'presencial'] as const;
export type CanalOrden = (typeof CANALES_ORDEN)[number];

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ApiFieldError {
  campo?: string;
  mensaje?: string;
  path?: string;
  msg?: string;
}

export interface ApiSuccessResponse<TData, TMeta = undefined> {
  success: true;
  message: string;
  data: TData;
  meta?: TMeta;
}

export interface ApiErrorResponse {
  success: false;
  message: string;
  errors?: ApiFieldError[];
}

export interface OrdenItem {
  id: number;
  orden_id: number;
  producto_id: number | null;
  variante_id: number | null;
  presentacion_id: number | null;
  nombre_producto: string;
  cantidad: number;
  precio_unitario: number;
}

export interface MovimientoCobro {
  id: number;
  orden_id: number;
  sesion_caja_id: number | null;
  pendiente_imputacion_caja?: boolean;
  monto: number;
  medio: MedioPago;
  estado: 'registrado' | 'anulado';
  referencia: string | null;
  notas: string | null;
  admin_id: number | null;
  responsable: string | null;
  created_at: string;
}

export interface OrdenHistorialEstado {
  id: number;
  orden_id: number;
  estado_anterior: OrdenEstado | null;
  estado_nuevo: OrdenEstado;
  origen: string;
  motivo: string | null;
  created_at: string;
}

export interface Orden {
  id: number;
  cliente_nombre: string;
  cliente_email: string | null;
  cliente_telefono: string | null;
  estado: OrdenEstado;
  canal: CanalOrden;
  tipo_cliente: TipoCliente;
  cliente_mayorista_id: number | null;
  usuario_id: string | null;
  vence_at: string | null;
  pagado_sin_registro: boolean;
  subtotal: number;
  descuento: number;
  total: number;
  metodo_envio: string | null;
  direccion_envio: string | null;
  notas: string | null;
  items: OrdenItem[];
  cobrado?: number;
  saldo?: number;
  diferencia?: number;
  cobros?: MovimientoCobro[];
  historial_estados?: OrdenHistorialEstado[];
  created_at: string;
  updated_at?: string;
}

export interface BuscarOrdenesMinoristasQuery {
  telefono?: string;
  estado?: OrdenEstado;
  page?: number;
  limit?: number;
}

export interface UpdateOrdenContactoInput {
  direccion_envio?: string | null;
  notas?: string | null;
}

export interface RegistrarCobroInput {
  orden_id: number;
  monto: number;
  medio: MedioPago;
  referencia?: string | null;
  notas?: string | null;
  origen?: 'agente_whatsapp';
  permitir_sin_caja_abierta?: boolean;
}

export interface OrdenResumenCobros {
  total: number;
  cobrado: number;
  saldo: number;
  diferencia: number;
}

export interface RegistrarCobroResult {
  movimiento: MovimientoCobro;
  orden: Orden;
  resumen: OrdenResumenCobros;
  replay: boolean;
}

export interface CambiarEstadoInput {
  estado: EstadoManual;
  motivo?: string;
}

export interface ListaOrdenesMeta {
  total: number;
  page: number;
  limit: number;
  porResolver?: number;
}

export interface MateApiClientInterface {
  obtenerOrden(ordenId: number): Promise<Orden>;
  buscarOrdenesMinoristas(query: BuscarOrdenesMinoristasQuery): Promise<{
    ordenes: Orden[];
    meta: ListaOrdenesMeta;
  }>;
  actualizarContactoOrden(
    ordenId: number,
    input: UpdateOrdenContactoInput,
  ): Promise<Orden>;
  registrarCobro(
    input: RegistrarCobroInput,
    idempotencyKey: string,
  ): Promise<RegistrarCobroResult>;
  cambiarEstadoOrden(
    ordenId: number,
    input: CambiarEstadoInput,
  ): Promise<Orden>;
}

export class ContractValidationError extends Error {
  readonly statusCode: number;
  readonly errors: ApiFieldError[];

  constructor(message: string, errors: ApiFieldError[] = [], statusCode = 400) {
    super(message);
    this.name = 'ContractValidationError';
    this.statusCode = statusCode;
    this.errors = errors;
  }
}

export class MateApiError extends Error {
  readonly statusCode: number;
  readonly errors: ApiFieldError[];

  constructor(statusCode: number, message: string, errors: ApiFieldError[] = []) {
    super(message);
    this.name = 'MateApiError';
    this.statusCode = statusCode;
    this.errors = errors;
  }

  get isUnauthorized(): boolean {
    return this.statusCode === 401;
  }

  get isForbidden(): boolean {
    return this.statusCode === 403;
  }

  get isNotFound(): boolean {
    return this.statusCode === 404;
  }

  get isConflict(): boolean {
    return this.statusCode === 409;
  }
}

export function esRetiro(metodoEnvio: string | null | undefined): boolean {
  return metodoEnvio === 'retiro' || metodoEnvio === 'Retiro en local';
}

export function toCents(value: number | string): number {
  const numeric = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(numeric)) {
    throw new ContractValidationError('El importe no es un número válido.');
  }
  return Math.round(numeric * 100);
}

export function fromCents(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

const MANUAL_TRANSITIONS: Record<OrdenEstado, ReadonlySet<OrdenEstado>> = {
  registrado: new Set<OrdenEstado>(['cancelado']),
  no_resuelto: new Set<OrdenEstado>(['cancelado']),
  pagado: new Set<OrdenEstado>(['para_enviar']),
  para_enviar: new Set<OrdenEstado>(['enviado']),
  enviado: new Set<OrdenEstado>(['entregado']),
  entregado: new Set<OrdenEstado>(),
  cancelado: new Set<OrdenEstado>(),
};

const AUTO_TRANSITIONS: Record<OrdenEstado, ReadonlySet<OrdenEstado>> = {
  registrado: new Set<OrdenEstado>(['pagado', 'no_resuelto']),
  no_resuelto: new Set<OrdenEstado>(['pagado']),
  pagado: new Set<OrdenEstado>(['registrado', 'no_resuelto']),
  para_enviar: new Set<OrdenEstado>(),
  enviado: new Set<OrdenEstado>(),
  entregado: new Set<OrdenEstado>(),
  cancelado: new Set<OrdenEstado>(),
};

export function canTransitionEstado(
  desde: OrdenEstado,
  hacia: OrdenEstado,
  ctx: { origen?: 'manual' | 'auto'; metodo_envio?: string | null } = {},
): boolean {
  const origen = ctx.origen ?? 'manual';
  if (desde === hacia) return false;
  if (origen === 'auto') {
    return AUTO_TRANSITIONS[desde].has(hacia);
  }
  if (hacia === 'pagado') return false;
  if (desde === 'para_enviar' && hacia === 'entregado') {
    return esRetiro(ctx.metodo_envio);
  }
  return MANUAL_TRANSITIONS[desde].has(hacia);
}

export function normalizePhoneDigits(raw: string): string {
  return raw.replace(/\D+/g, '');
}

/**
 * Compara teléfonos normalizados tolerando prefijo país/móvil de Argentina (+54 / 549 / 0)
 * cuando ambos tienen al menos 10 dígitos locales.
 */
export function phonesMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  const da = normalizePhoneDigits(a);
  const db = normalizePhoneDigits(b);
  if (!da || !db) return false;
  if (da === db) return true;

  const stripArPrefix = (digits: string): string => {
    let normalized = digits;
    if (normalized.startsWith('549') && normalized.length >= 13) normalized = normalized.slice(3);
    else if (normalized.startsWith('54') && normalized.length >= 12) normalized = normalized.slice(2);
    if (normalized.startsWith('0') && normalized.length >= 11) normalized = normalized.slice(1);
    if (normalized.length === 12) {
      if (normalized.startsWith('1115')) {
        normalized = `11${normalized.slice(4)}`;
      } else if (normalized.slice(3, 5) === '15') {
        normalized = `${normalized.slice(0, 3)}${normalized.slice(5)}`;
      } else if (normalized.slice(4, 6) === '15') {
        normalized = `${normalized.slice(0, 4)}${normalized.slice(6)}`;
      }
    }
    return normalized;
  };

  const ca = stripArPrefix(da);
  const cb = stripArPrefix(db);
  return ca.length >= 10 && cb.length >= 10 && ca === cb;
}

const ALLOWED_CONTACTO_KEYS = new Set(['direccion_envio', 'notas']);

export function parseUpdateOrdenContactoInput(raw: unknown): UpdateOrdenContactoInput {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractValidationError('El cuerpo debe ser un objeto JSON.');
  }

  const record = raw as Record<string, unknown>;
  const forbiddenKeys = Object.keys(record).filter((k) => !ALLOWED_CONTACTO_KEYS.has(k));
  if (forbiddenKeys.length > 0) {
    throw new ContractValidationError(
      'Se enviaron campos no permitidos para actualización de contacto.',
      forbiddenKeys.map((campo) => ({
        campo,
        mensaje: `El campo '${campo}' no es editable desde este endpoint.`,
      })),
    );
  }

  const out: UpdateOrdenContactoInput = {};
  if ('direccion_envio' in record) {
    const val = record.direccion_envio;
    if (val !== null && typeof val !== 'string') {
      throw new ContractValidationError('direccion_envio debe ser texto o null.', [
        { campo: 'direccion_envio', mensaje: 'Tipo inválido.' },
      ]);
    }
    const trimmed = val === null ? null : val.trim();
    if (trimmed !== null && trimmed.length > 1000) {
      throw new ContractValidationError('La dirección supera los 1000 caracteres.', [
        { campo: 'direccion_envio', mensaje: 'Máximo 1000 caracteres.' },
      ]);
    }
    out.direccion_envio = trimmed === '' ? null : trimmed;
  }

  if ('notas' in record) {
    const val = record.notas;
    if (val !== null && typeof val !== 'string') {
      throw new ContractValidationError('notas debe ser texto o null.', [
        { campo: 'notas', mensaje: 'Tipo inválido.' },
      ]);
    }
    const trimmed = val === null ? null : val.trim();
    if (trimmed !== null && trimmed.length > 1000) {
      throw new ContractValidationError('Las notas superan los 1000 caracteres.', [
        { campo: 'notas', mensaje: 'Máximo 1000 caracteres.' },
      ]);
    }
    out.notas = trimmed === '' ? null : trimmed;
  }

  if (!('direccion_envio' in out) && !('notas' in out)) {
    throw new ContractValidationError(
      'Debés incluir al menos direccion_envio o notas para actualizar.',
    );
  }

  return out;
}

const ALLOWED_COBRO_KEYS = new Set([
  'orden_id',
  'monto',
  'medio',
  'referencia',
  'notas',
  'origen',
  'permitir_sin_caja_abierta',
]);

export function parseRegistrarCobroInput(raw: unknown): RegistrarCobroInput {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractValidationError('El cuerpo del cobro debe ser un objeto JSON.');
  }
  const record = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((k) => !ALLOWED_COBRO_KEYS.has(k));
  if (unknownKeys.length > 0) {
    throw new ContractValidationError(
      'El cuerpo del cobro contiene campos no permitidos.',
      unknownKeys.map((campo) => ({ campo, mensaje: 'Campo no permitido.' })),
    );
  }

  const ordenId = Number(record.orden_id);
  if (!Number.isInteger(ordenId) || ordenId < 1) {
    throw new ContractValidationError('orden_id inválido.', [
      { campo: 'orden_id', mensaje: 'Debe ser un entero positivo.' },
    ]);
  }

  const monto = Number(record.monto);
  if (!Number.isFinite(monto) || toCents(monto) <= 0) {
    throw new ContractValidationError('El monto debe ser mayor a 0.', [
      { campo: 'monto', mensaje: 'Debe ser un importe positivo.' },
    ]);
  }

  const medio = record.medio;
  if (typeof medio !== 'string' || !MEDIOS_PAGO.includes(medio as MedioPago)) {
    throw new ContractValidationError('Medio de pago inválido.', [
      { campo: 'medio', mensaje: 'Medio de pago no soportado.' },
    ]);
  }

  const referencia =
    record.referencia == null
      ? null
      : typeof record.referencia === 'string'
        ? record.referencia.trim() || null
        : (() => {
            throw new ContractValidationError('referencia inválida.');
          })();

  if (referencia && referencia.length > 150) {
    throw new ContractValidationError('referencia supera los 150 caracteres.');
  }

  const notas =
    record.notas == null
      ? null
      : typeof record.notas === 'string'
        ? record.notas.trim() || null
        : (() => {
            throw new ContractValidationError('notas inválidas.');
          })();

  if (notas && notas.length > 1000) {
    throw new ContractValidationError('notas supera los 1000 caracteres.');
  }

  if (medio === 'otro' && !referencia && !notas) {
    throw new ContractValidationError(
      'Cuando el medio es "otro", debés indicar referencia o notas.',
    );
  }

  if (record.origen !== undefined && record.origen !== 'agente_whatsapp') {
    throw new ContractValidationError('origen inválido.');
  }

  if (
    record.permitir_sin_caja_abierta !== undefined &&
    typeof record.permitir_sin_caja_abierta !== 'boolean'
  ) {
    throw new ContractValidationError('permitir_sin_caja_abierta debe ser booleano.');
  }

  return {
    orden_id: ordenId,
    monto: fromCents(toCents(monto)),
    medio: medio as MedioPago,
    referencia,
    notas,
    origen: record.origen as 'agente_whatsapp' | undefined,
    permitir_sin_caja_abierta: record.permitir_sin_caja_abierta as boolean | undefined,
  };
}

export function parseCambiarEstadoInput(raw: unknown): CambiarEstadoInput {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractValidationError('El cuerpo debe ser un objeto JSON.');
  }
  const record = raw as Record<string, unknown>;
  const estado = record.estado;
  if (
    typeof estado !== 'string' ||
    !ESTADOS_MANUALES.includes(estado as EstadoManual)
  ) {
    throw new ContractValidationError('Estado no válido para actualización manual.', [
      { campo: 'estado', mensaje: 'Solo se permiten para_enviar, enviado, entregado o cancelado.' },
    ]);
  }

  if (estado === 'cancelado') {
    if (typeof record.motivo !== 'string') {
      throw new ContractValidationError('Ingresá el motivo de cancelación.', [
        { campo: 'motivo', mensaje: 'Obligatorio al cancelar.' },
      ]);
    }
    const motivo = record.motivo.trim();
    if (motivo.length < 3 || motivo.length > 500) {
      throw new ContractValidationError(
        'El motivo debe tener entre 3 y 500 caracteres.',
        [{ campo: 'motivo', mensaje: 'Longitud entre 3 y 500 caracteres.' }],
      );
    }
    return { estado, motivo };
  }

  return { estado: estado as EstadoManual };
}

/**
 * Genera una Idempotency-Key UUID v5 determinista (RFC 4122) aceptada por UUID_RE.
 */
export function buildCobroIdempotencyKey(ordenId: number, paymentRef: string): string {
  if (!Number.isInteger(ordenId) || ordenId < 1) {
    throw new ContractValidationError('ordenId inválido para Idempotency-Key.');
  }
  const normalizedRef = paymentRef.trim();
  if (!normalizedRef) {
    throw new ContractValidationError('paymentRef es obligatorio para Idempotency-Key.');
  }

  const hash = createHash('sha256')
    .update(`encontrarte:cobro:v1:${ordenId}:${normalizedRef}`)
    .digest();

  const bytes = Uint8Array.from(hash.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant RFC 4122

  const hex = Buffer.from(bytes).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/**
 * Compara tokens de servicio en tiempo constante hasheando ambos valores a 32 bytes
 * para evitar filtración de longitud por timing.
 */
export function verifyServiceTokenConstantTime(
  provided: string | undefined,
  expected: string,
): boolean {
  if (!provided || !expected) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
