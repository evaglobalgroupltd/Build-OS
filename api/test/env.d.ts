declare namespace Cloudflare {
  interface Env {
    DB: D1Database
    FILES: R2Bucket
    JWT_SECRET: string
    ENVIRONMENT: string
    ALLOWED_ORIGINS: string
    PLATFORM_FEE_BPS: string
    PAYMENT_PROVIDER: string
    PAYMENT_WEBHOOK_SECRET: string
    TEST_MIGRATIONS: import('@cloudflare/vitest-plugin').D1Migration[]
  }
}
