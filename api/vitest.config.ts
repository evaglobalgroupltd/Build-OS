import { defineConfig } from 'vitest/config'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'

export default defineConfig(async () => {
  const migrations = await readD1Migrations(new URL('./migrations', import.meta.url).pathname)

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            JWT_SECRET: 'test-secret-only-for-tests-0123456789abcdef',
            PAYMENT_WEBHOOK_SECRET: 'test-webhook-secret-0123456789',
            PAYSTACK_SECRET_KEY: 'sk_test_unit_tests_only',
            RESEND_API_KEY: 're_test_unit_tests_only',
            EMAIL_FROM: 'Build OS <no-reply@example.com>',
            APP_URL: 'https://app.example.com',
            PLATFORM_FEE_BPS: '250', // 2.5%, so the tests exercise the fee maths
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: { setupFiles: ['./test/setup.ts'] },
  }
})
