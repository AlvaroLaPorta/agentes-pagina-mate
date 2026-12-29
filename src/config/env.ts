import type { PedidosMinoristasConfig } from '../agents/pedidos-minoristas/machine.ts';
import type { MateApiAuthConfig } from '../clients/mate-api.client.ts';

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
  mateApiAuth: MateApiAuthConfig;
  mateApiAutoOpenCaja: boolean;
  /** Token de servicio opcional (presente en modo service_token; retrocompatible). */
  mateApiServiceToken?: string;
  internalSchedulerToken: string;
  stateTableName?: string;
  awsRegion?: string;
  dynamodbEndpoint?: string;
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

function loadMateApiAuth(env: NodeJS.ProcessEnv): {
  auth: MateApiAuthConfig;
  serviceToken?: string;
} {
  const rawMode = (env.MATE_API_AUTH_MODE ?? 'service_token').trim().toLowerCase();

  if (rawMode === 'admin_login') {
    return {
      auth: {
        mode: 'admin_login',
        email: requiredEnv(env, 'MATE_API_ADMIN_EMAIL'),
        password: requiredEnv(env, 'MATE_API_ADMIN_PASSWORD'),
      },
    };
  }

  if (rawMode === 'bearer') {
    return {
      auth: {
        mode: 'bearer',
        bearerToken: requiredEnv(env, 'MATE_API_BEARER_TOKEN'),
      },
    };
  }

  if (rawMode === 'service_token') {
    const serviceToken = requiredEnv(env, 'MATE_API_SERVICE_TOKEN');
    return {
      auth: { mode: 'service_token', serviceToken },
      serviceToken,
    };
  }

  throw new Error(
    'MATE_API_AUTH_MODE debe ser "admin_login", "bearer" o "service_token".',
  );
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
  const { auth: mateApiAuth, serviceToken: mateApiServiceToken } = loadMateApiAuth(env);
  const whatsappVerifyToken = requiredEnv(env, 'WHATSAPP_VERIFY_TOKEN');
  const internalSchedulerToken =
    env.INTERNAL_SCHEDULER_TOKEN?.trim() ||
    mateApiServiceToken ||
    whatsappVerifyToken;

  return {
    port: parsePositiveNumber(env.PORT, 3001, 'PORT'),
    llmProvider: rawProvider,
    geminiApiKey,
    geminiModel: env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
    whatsappVerifyToken,
    whatsappAppSecret: requiredEnv(env, 'WHATSAPP_APP_SECRET'),
    whatsappPhoneNumberId: requiredEnv(env, 'WHATSAPP_PHONE_NUMBER_ID'),
    whatsappAccessToken: requiredEnv(env, 'WHATSAPP_ACCESS_TOKEN'),
    mateApiBaseUrl: requiredEnv(env, 'MATE_API_BASE_URL'),
    mateApiAuth,
    mateApiAutoOpenCaja: (env.MATE_API_AUTO_OPEN_CAJA ?? 'false').trim().toLowerCase() === 'true',
    mateApiServiceToken,
    internalSchedulerToken,
    stateTableName: env.STATE_TABLE_NAME?.trim() || undefined,
    awsRegion: env.AWS_REGION?.trim() || undefined,
    dynamodbEndpoint: env.DYNAMODB_ENDPOINT?.trim() || undefined,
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
