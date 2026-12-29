import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadRuntimeConfig } from '../../src/config/env.ts';
import { resetLambdaRuntimeCache, webhookHandler } from '../../src/lambda.ts';

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    PORT: '3001',
    LLM_PROVIDER: 'mock',
    WHATSAPP_VERIFY_TOKEN: 'verify-synthetic',
    WHATSAPP_APP_SECRET: 'secret-synthetic',
    WHATSAPP_PHONE_NUMBER_ID: '100200300',
    WHATSAPP_ACCESS_TOKEN: 'access-synthetic',
    MATE_API_BASE_URL: 'https://api.example.com',
    MATE_API_SERVICE_TOKEN: 'service-synthetic',
    ADMIN_PHONES: '5491100001111, 5491100002222',
    BANK_ALIAS: 'ENCONTRARTE.MATES',
    BANK_CBU: '0000003100012345678901',
    BANK_TITULAR: 'Encontrarte Infusiones',
    PICKUP_ADDRESS: 'Av. Demo 456',
    PICKUP_HOURS: 'Lun a Vie 10-18h',
    ...overrides,
  };
}

describe('Configuración de entorno, Lambda handler y plantilla AWS CloudFormation (Task 8)', () => {
  it('carga configuración válida en modo mock sin GEMINI_API_KEY y exige GEMINI_API_KEY en modo gemini', () => {
    const cfgMock = loadRuntimeConfig(validEnv({ LLM_PROVIDER: 'mock', GEMINI_API_KEY: undefined }));
    assert.equal(cfgMock.llmProvider, 'mock');
    assert.equal(cfgMock.adminPhones.length, 2);
    assert.equal(cfgMock.agentConfig.primaryAdminPhone, '5491100001111');

    assert.throws(
      () => loadRuntimeConfig(validEnv({ LLM_PROVIDER: 'gemini', GEMINI_API_KEY: '' })),
      /GEMINI_API_KEY/,
    );

    const cfgGemini = loadRuntimeConfig(
      validEnv({ LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'synthetic-gemini-key' }),
    );
    assert.equal(cfgGemini.llmProvider, 'gemini');
    assert.equal(cfgGemini.geminiModel, 'gemini-2.5-flash');
  });

  it('falla rápido si falta una variable obligatoria o si LLM_PROVIDER es inválido', () => {
    assert.throws(
      () => loadRuntimeConfig(validEnv({ WHATSAPP_APP_SECRET: '' })),
      /WHATSAPP_APP_SECRET/,
    );
    assert.throws(
      () => loadRuntimeConfig(validEnv({ LLM_PROVIDER: 'otro' })),
      /LLM_PROVIDER/,
    );
  });

  it('Lambda webhookHandler atiende /health antes de secretos y verifica GET /webhook/whatsapp', async () => {
    resetLambdaRuntimeCache();
    const healthRes = await webhookHandler({
      requestContext: { http: { method: 'GET', path: '/health' } },
      rawPath: '/health',
    });
    assert.equal(healthRes.statusCode, 200);
    assert.match(healthRes.body, /agentes-pagina-mate/);

    const envBackup = { ...process.env };
    try {
      Object.assign(process.env, validEnv());
      resetLambdaRuntimeCache();
      const verifyRes = await webhookHandler({
        requestContext: { http: { method: 'GET', path: '/webhook/whatsapp' } },
        rawPath: '/webhook/whatsapp',
        rawQueryString:
          'hub.mode=subscribe&hub.verify_token=verify-synthetic&hub.challenge=chal-ok',
      });
      assert.equal(verifyRes.statusCode, 200);
      assert.equal(verifyRes.body, 'chal-ok');
    } finally {
      for (const k of Object.keys(validEnv())) {
        if (envBackup[k] === undefined) delete process.env[k];
        else process.env[k] = envBackup[k];
      }
      resetLambdaRuntimeCache();
    }
  });

  it('plantilla CloudFormation cumple controles de seguridad, GSIs, secretos dinámicos y límites de tamaño', () => {
    const templatePath = resolve('infra/aws/template.yaml');
    const raw = readFileSync(templatePath, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');

    assert.equal(bytes < 51_200, true, `Template demasiado grande (${bytes} bytes)`);
    assert.match(raw, /AWSAgentToolkit:\s*aws-cloudformation@3/);
    assert.match(raw, /DeletionPolicy:\s*Retain/);
    assert.match(raw, /UpdateReplacePolicy:\s*Retain/);
    assert.match(raw, /SSEEnabled:\s*true/);
    assert.match(raw, /PointInTimeRecoveryEnabled:\s*true/);
    assert.match(raw, /IndexName:\s*GSI1/);
    assert.match(raw, /IndexName:\s*GSI2/);
    assert.match(raw, /\$\{StateTable\.Arn\}\/index\/\*/);
    assert.match(raw, /Runtime:\s*nodejs22\.x/);
    assert.match(raw, /SourceArn:/);
    assert.match(raw, /secretsmanager:GetSecretValue/);
    assert.match(raw, /\{\{resolve:secretsmanager:\$\{SecretsName\}:SecretString:WHATSAPP_APP_SECRET\}\}/);
    assert.match(raw, /BANK_ALIAS:/);
    assert.match(raw, /BANK_CBU:/);
    assert.match(raw, /BANK_TITULAR:/);
    assert.equal(raw.includes('FullAccess'), false);
  });
});
