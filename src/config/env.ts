import type { PedidosMinoristasConfig } from '../agents/pedidos-minoristas/machine.ts';

export interface RuntimeConfig {
  port: number;
  llmProvider: 'gemini' | 'mock';
  geminiApiKey?: string;
  geminiModel: string;
  whatsappVerifyToken: string;
  whatsappAppSecret: string;
  whatsappPhoneNumberId: string;
  whatsappAccessToken: string;
  mateApiBaseUrl: string;
  mateApiServiceToken: string;
  adminPhones: string[];
  agentConfig: PedidosMinoristasConfig;
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const val = env[name]?.trim();
  if (!val) {
    throw new Error(`Falta variable de entorno obligatoria: ${name}`);
  }
  return val;
}

function parsePositiveNumber(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (!raw || !raw.trim()) return fallback;
  const num = Number(raw.trim());
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Variable ${name} debe ser un número positivo.`);
  }
  return num;
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const rawProvider = (env.LLM_PROVIDER ?? 'gemini').trim().toLowerCase();
  if (rawProvider !== 'gemini' && rawProvider !== 'mock') {
    throw new Error('LLM_PROVIDER debe ser "gemini" o "mock".');
  }

  const geminiApiKey = env.GEMINI_API_KEY?.trim() || undefined;
  if (rawProvider === 'gemini' && !geminiApiKey) {
    throw new Error('Falta GEMINI_API_KEY cuando LLM_PROVIDER=gemini.');
  }

  const adminPhones = requiredEnv(env, 'ADMIN_PHONES')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (adminPhones.length === 0) {
    throw new Error('ADMIN_PHONES debe incluir al menos un teléfono administrador.');
  }

  const primaryAdminPhone = adminPhones[0]!;

  return {
    port: parsePositiveNumber(env.PORT, 3001, 'PORT'),
    llmProvider: rawProvider,
    geminiApiKey,
    geminiModel: env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
    whatsappVerifyToken: requiredEnv(env, 'WHATSAPP_VERIFY_TOKEN'),
    whatsappAppSecret: requiredEnv(env, 'WHATSAPP_APP_SECRET'),
    whatsappPhoneNumberId: requiredEnv(env, 'WHATSAPP_PHONE_NUMBER_ID'),
    whatsappAccessToken: requiredEnv(env, 'WHATSAPP_ACCESS_TOKEN'),
    mateApiBaseUrl: requiredEnv(env, 'MATE_API_BASE_URL'),
    mateApiServiceToken: requiredEnv(env, 'MATE_API_SERVICE_TOKEN'),
    adminPhones,
    agentConfig: {
      storeName: env.STORE_NAME?.trim() || 'Encontrarte Infusiones',
      storeUrl: env.STORE_URL?.trim() || 'https://encontrarte.example.com',
      primaryAdminPhone,
      bankDetails: {
        alias: requiredEnv(env, 'BANK_ALIAS'),
        cbu: requiredEnv(env, 'BANK_CBU'),
        titular: requiredEnv(env, 'BANK_TITULAR'),
        banco: env.BANK_NAME?.trim() || undefined,
      },
      pickupDetails: {
        direccion: requiredEnv(env, 'PICKUP_ADDRESS'),
        horarios: requiredEnv(env, 'PICKUP_HOURS'),
      },
      paymentReminderHours: parsePositiveNumber(
        env.PAYMENT_REMINDER_HOURS,
        6,
        'PAYMENT_REMINDER_HOURS',
      ),
      deliveryCheckHours: parsePositiveNumber(
        env.DELIVERY_CHECK_HOURS,
        2,
        'DELIVERY_CHECK_HOURS',
      ),
    },
  };
}
