import { createHash } from 'node:crypto';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface StructuredLogger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

const SENSITIVE_KEY_RE =
  /(phone|tel|telefono|wa_id|from|to|address|direccion|email|mail|token|secret|authorization|password|cbu|cvu|alias|comprobante|receipt|rawbody|signature|notas)/i;

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const LONG_DIGITS_RE = /(?:\+?\d[\d\s()-]{7,}\d)/g;

/**
 * Devuelve una huella corta irreversible de un teléfono para correlación en logs sin exponer PII.
 */
export function pseudonymizePhone(phone: string | null | undefined): string {
  if (!phone) return 'phone:none';
  const digits = phone.replace(/\D+/g, '');
  if (!digits) return 'phone:none';
  const digest = createHash('sha256').update(`phone:${digits}`).digest('hex').slice(0, 10);
  return `phone:${digest}`;
}

export function redactText(value: string): string {
  return value
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(LONG_DIGITS_RE, '[REDACTED_NUMBER]');
}

export function sanitizeLogValue(value: unknown, key?: string, depth = 0): unknown {
  if (depth > 5) return '[TRUNCATED]';
  if (key && SENSITIVE_KEY_RE.test(key)) {
    return '[REDACTED]';
  }
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, undefined, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeLogValue(v, k, depth + 1);
    }
    return out;
  }
  return '[UNSERIALIZABLE]';
}

export function createStructuredLogger(
  sink: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): StructuredLogger {
  const emit = (level: LogLevel, event: string, fields?: Record<string, unknown>): void => {
    const payload = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(fields ? (sanitizeLogValue(fields) as Record<string, unknown>) : {}),
    };
    sink(JSON.stringify(payload));
  };

  return {
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}
