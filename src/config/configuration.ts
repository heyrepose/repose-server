import { z } from "zod";

/**
 * Env schema — validated on boot so a missing/invalid var fails fast at startup
 * rather than surfacing as a runtime 500 in production.
 */
export const DEV_ACCESS_SECRET = "dev-access-secret-change-me";

const envObject = z.object({
  NODE_ENV: z
    .enum(["development", "test", "staging", "production"])
    .default("development"),
  PORT: z.coerce.number().default(4000),
  CORS_ORIGINS: z.string().default("http://localhost:4001"),
  /** Public base URL of the web app; used to build links in verification / reset emails. */
  WEB_BASE_URL: z.string().url().default("http://localhost:4001"),
  /**
   * Number of reverse-proxy hops in front of the API (Railway = 1; Cloudflare + Railway = 2).
   * Needed so rate limiting and secure-cookie detection see the real client, not the proxy.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().default("redis://localhost:6379"),

  // JWT — access is RS256 when keys provided, otherwise falls back to HS256 dev secret.
  JWT_ACCESS_PRIVATE_KEY: z.string().optional(),
  JWT_ACCESS_PUBLIC_KEY: z.string().optional(),
  JWT_ACCESS_SECRET: z.string().default(DEV_ACCESS_SECRET),
  JWT_ACCESS_TTL: z.coerce.number().default(900),
  JWT_REFRESH_TTL: z.coerce.number().default(60 * 60 * 24 * 30),

  // OTP
  OTP_DELIVERY_PROVIDER: z
    .enum(["console", "unifonic", "twilio"])
    .default("console"),
  OTP_TTL_SECONDS: z.coerce.number().default(300),
  OTP_MAX_ATTEMPTS: z.coerce.number().default(5),

  // Google sign-in (OAuth "Web application" client id). Blank = feature disabled (POST /auth/google → 503).
  GOOGLE_CLIENT_ID: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().optional(),
  ),

  // Search — treat blank Railway vars as unset so defaults apply.
  MEILISEARCH_HOST: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().default("http://localhost:7700"),
  ),
  MEILISEARCH_API_KEY: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().min(1).default("dev-master-key"),
  ),

  // Cloudinary — prefer CLOUDINARY_URL (API environment variable from console).
  // Format: cloudinary://<api_key>:<api_secret>@<cloud_name>
  CLOUDINARY_URL: z.string().optional(),
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  CLOUDINARY_UPLOAD_FOLDER: z.string().default("repose"),

  // Stripe — hosted Checkout, no publishable key needed. There is no mock mode: without
  // STRIPE_SECRET_KEY, payment endpoints answer 503 PAYMENT_NOT_CONFIGURED.
  // Blank values (e.g. unset Railway vars) are treated as unset.
  STRIPE_SECRET_KEY: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().optional(),
  ),
  // `whsec_…` from `stripe listen` (local) or the Dashboard endpoint (deployed).
  STRIPE_WEBHOOK_SECRET: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().optional(),
  ),

  // Push
  FCM_SERVICE_ACCOUNT_JSON: z.string().optional(),

  // Commission & order timings
  COMMISSION_RATE: z.coerce.number().default(0.1),
  ORDER_AUTO_CONFIRM_DAYS: z.coerce.number().default(7),
  ORDER_SHIP_TIMEOUT_DAYS: z.coerce.number().default(5),
  ORDER_DISPUTE_WINDOW_DAYS: z.coerce.number().default(3),
  WALLET_CLEARANCE_DAYS: z.coerce.number().default(7),

  // Seed
  SEED_ADMIN_EMAIL: z.string().email().optional(),
  SEED_ADMIN_PASSWORD: z.string().optional(),
});

/**
 * Staging/production must never boot with the dev JWT secret, a blank secret
 * (blank Railway vars arrive as "" and bypass zod defaults), or half an RS256 key pair.
 */
const envSchema = envObject.superRefine((env, ctx) => {
  // Money safety: a live Stripe key must never be used outside production.
  if (env.STRIPE_SECRET_KEY?.startsWith("sk_live_") && env.NODE_ENV !== "production") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["STRIPE_SECRET_KEY"],
      message:
        "is a LIVE key (sk_live_…) but NODE_ENV is not production — use a sandbox sk_test_… key",
    });
  }

  if (env.NODE_ENV !== "production" && env.NODE_ENV !== "staging") return;

  for (const key of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"] as const) {
    if (!env[key]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: "is required in staging/production (payments have no mock mode)",
      });
    }
  }

  const hasPrivate = Boolean(env.JWT_ACCESS_PRIVATE_KEY?.trim());
  const hasPublic = Boolean(env.JWT_ACCESS_PUBLIC_KEY?.trim());
  if (hasPrivate !== hasPublic) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["JWT_ACCESS_PRIVATE_KEY"],
      message: "JWT_ACCESS_PRIVATE_KEY and JWT_ACCESS_PUBLIC_KEY must be set together",
    });
  }
  if (env.MEILISEARCH_API_KEY === "dev-master-key") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["MEILISEARCH_API_KEY"],
      message: "must be set to a unique key in staging/production",
    });
  }
  if (!hasPrivate) {
    const secret = env.JWT_ACCESS_SECRET;
    if (secret === DEV_ACCESS_SECRET || secret.trim().length < 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["JWT_ACCESS_SECRET"],
        message:
          "must be a unique secret of at least 32 characters in staging/production " +
          "(or provide JWT_ACCESS_PRIVATE_KEY + JWT_ACCESS_PUBLIC_KEY)",
      });
    }
  }
});

export type AppConfig = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): AppConfig {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}

export default (): AppConfig => validateEnv(process.env);
