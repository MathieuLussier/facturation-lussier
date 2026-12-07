import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

function apiEnvironment(stack, override, settings = {}) {
  const prefix = stack.toUpperCase();
  const env = { PATH: process.env.PATH };
  for (const key of [
    'DB_ADMIN_PASSWORD',
    'DB_MIGRATE_PASSWORD',
    'DB_PASSWORD',
    'JWT_ACCESS_SECRET',
    'JWT_REFRESH_SECRET',
    'WEB_ORIGIN',
  ]) {
    env[`${prefix}_${key}`] = 'fixture';
  }
  const args = ['compose', '--env-file', '/dev/null', '-f', `compose.${stack}.yaml`];
  if (override) args.push('-f', 'compose.staging.smtp.yaml');
  args.push('config', '--format', 'json');
  const config = execFileSync('docker', args, { env: { ...env, ...settings }, encoding: 'utf8' });
  return JSON.parse(config).services.api.environment;
}

test('production requires an explicit SMTP host and delivery mode', () => {
  const defaults = apiEnvironment('production', false);
  assert.equal(defaults.SMTP_HOST, '');
  assert.equal(defaults.SMTP_DEPLOYMENT_MODE, '');
  const api = apiEnvironment('production', false, {
    PRODUCTION_SMTP_HOST: 'smtp.example.test',
    PRODUCTION_SMTP_DEPLOYMENT_MODE: 'production',
  });
  assert.equal(api.NODE_ENV, 'production');
  assert.equal(api.SMTP_DEPLOYMENT_MODE, 'production');
  assert.equal(api.SMTP_HOST, 'smtp.example.test');
});

test('demo override injects the private mailbox and fixes the delivery mode', () => {
  assert.equal(apiEnvironment('staging', false).SMTP_HOST, '');
  const defaults = apiEnvironment('staging', true);
  assert.equal(defaults.SMTP_HOST, '');
  assert.equal(defaults.SMTP_TEST_RECIPIENT, '');
  const api = apiEnvironment('staging', true, {
    STAGING_SMTP_HOST: 'smtp.example.test',
    STAGING_SMTP_TEST_RECIPIENT: 'capture@example.test',
  });
  assert.equal(api.NODE_ENV, 'production');
  assert.equal(api.SMTP_DEPLOYMENT_MODE, 'demo');
  assert.equal(api.SMTP_TEST_RECIPIENT, 'capture@example.test');
  assert.equal(api.SMTP_HOST, 'smtp.example.test');
});
