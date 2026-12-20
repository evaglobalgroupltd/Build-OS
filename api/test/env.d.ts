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
    EMAIL_LOG_ONLY?: string
    RESEND_API_KEY?: string
    EMAIL_FROM?: string
    APP_URL?: string
    PAYSTACK_SECRET_KEY?: string
    PAYSTACK_CALLBACK_URL?: string
    REQUIRE_VERIFIED_EMAIL?: string
    REQUIRE_VERIFIED_TO_BID?: string
    WITHDRAW_REQUIRE_VERIFIED?: string
    WITHDRAW_DAILY_LIMIT_KOBO?: string
    TEST_MIGRATIONS: import('@cloudflare/vitest-plugin').D1Migration[]
  }
}
