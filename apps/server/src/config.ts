import { z } from "zod";

const emptyToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => {
    if (typeof value === "string" && value.trim() === "") return undefined;
    return value;
  }, schema);

const booleanFromEnv = z.preprocess((value) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "") return undefined;
    return ["1", "true", "yes", "on"].includes(normalized);
  }
  return value;
}, z.boolean());

const numberFromEnv = (fallback: number) =>
  z.preprocess((value) => {
    if (typeof value === "string" && value.trim() === "") return undefined;
    if (typeof value === "string") return Number(value);
    return value;
  }, z.number().finite().default(fallback));

const optionalString = emptyToUndefined(z.string().optional());

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: numberFromEnv(8080).pipe(z.number().int().min(1).max(65535)),
  HOST: z.string().min(1).default("0.0.0.0"),
  OVO_PUBLIC_BASE_URL: optionalString,
  OVO_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  OVO_TRUST_PROXY: booleanFromEnv.default(false),

  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgres://ovo:ovo@localhost:5432/helloovo"),

  BETTER_AUTH_SECRET: optionalString,
  OVO_ENCRYPTION_KEY: optionalString,
  OVO_SERVER_SIGNING_KEY_PEM: optionalString,

  OVO_SIGNUP_INVITE_CODE: optionalString,
  OVO_TURNSTILE_SITE_KEY: optionalString,
  OVO_TURNSTILE_SECRET_KEY: optionalString,

  OVO_RESEND_API_KEY: optionalString,
  OVO_EMAIL_FROM: z.string().min(1).default("OvO <hello@localhost>"),

  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,

  S3_ENDPOINT: optionalString,
  S3_REGION: z.string().min(1).default("auto"),
  S3_BUCKET: optionalString,
  S3_ACCESS_KEY_ID: optionalString,
  S3_SECRET_ACCESS_KEY: optionalString,
  S3_FORCE_PATH_STYLE: booleanFromEnv.default(false),

  LANGFUSE_PUBLIC_KEY: optionalString,
  LANGFUSE_SECRET_KEY: optionalString,
  LANGFUSE_BASE_URL: optionalString,
  OVO_LANGFUSE_ENVIRONMENT: optionalString,

  OVO_SEARXNG_ENABLED: booleanFromEnv.default(false),
  OVO_SEARXNG_URL: optionalString,

  OVO_OPENSANDBOX_DOMAIN: optionalString,
  OVO_OPENSANDBOX_NODES: optionalString,
  OVO_OPENSANDBOX_API_KEY: optionalString,
  OVO_OPENSANDBOX_IMAGE: optionalString,
  OVO_OPENSANDBOX_MAX_ACTIVE: numberFromEnv(1).pipe(z.number().int().min(0)),
  OVO_OPENSANDBOX_TIMEOUT_SECONDS: numberFromEnv(600).pipe(z.number().int().min(30)),
  OVO_OPENSANDBOX_WARM_TTL_SECONDS: numberFromEnv(900).pipe(z.number().int().min(0)),
  OVO_OPENSANDBOX_USE_SERVER_PROXY: optionalString,
  OVO_OPENSANDBOX_CPU: optionalString,
  OVO_OPENSANDBOX_MEMORY: optionalString,
  OVO_OPENSANDBOX_CF_ACCESS_CLIENT_ID: optionalString,
  OVO_OPENSANDBOX_CF_ACCESS_CLIENT_SECRET: optionalString,

  OVO_WORKSPACE_QUOTA_MB: numberFromEnv(500).pipe(z.number().int().min(1)),
  REDIS_URL: optionalString,
  OVO_DESKTOP_SERVER_URL: optionalString,

  OVO_FREE_MODEL_ENABLED: booleanFromEnv.default(false),
  OVO_FREE_MODEL_LABEL: optionalString,
  OVO_FREE_MODEL_PROVIDER: z
    .enum(["openai", "anthropic", "google", "openai_compatible"])
    .default("openai_compatible"),
  OVO_FREE_MODEL_BASE_URL: optionalString,
  OVO_FREE_MODEL_API_KEY: optionalString,
  OVO_FREE_MODEL_ID: optionalString,
  OVO_FREE_MODEL_SUPPORTS_VISION: booleanFromEnv.default(false),
  OVO_FREE_MODEL_CONTEXT_WINDOW: optionalString,
  OVO_FREE_MODEL_REASONING_LEVELS: optionalString,
  OVO_FREE_MODEL_DAILY_TOKENS: numberFromEnv(10_000_000).pipe(z.number().int().min(0)),
  OVO_FREE_MODEL_MAX_CONCURRENCY: numberFromEnv(1).pipe(z.number().int().min(1)),
});

export type RawEnv = z.infer<typeof envSchema>;

export interface OpenSandboxNodeConfig {
  id: string;
  domain: string;
  apiKey?: string;
  image: string;
  maxActive: number;
  timeoutSeconds: number;
  warmTtlSeconds: number;
  useServerProxy?: boolean;
  cpu: string;
  memory: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

const openSandboxNodeEnvSchema = z.object({
  id: z.string().min(1).max(64),
  domain: z.string().min(1),
  apiKey: z.string().min(1).optional(),
  image: z.string().min(1).optional(),
  maxActive: z.number().int().min(0).optional(),
  timeoutSeconds: z.number().int().min(30).optional(),
  warmTtlSeconds: z.number().int().min(0).optional(),
  useServerProxy: z.boolean().optional(),
  cpu: z.string().min(1).optional(),
  memory: z.string().min(1).optional(),
  cfAccessClientId: z.string().min(1).optional(),
  cfAccessClientSecret: z.string().min(1).optional(),
});

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  isProduction: boolean;
  port: number;
  host: string;
  publicBaseUrl: string;
  logLevel: "debug" | "info" | "warn" | "error";
  trustProxy: boolean;
  databaseUrl: string;
  betterAuthSecret: string;
  encryptionKey?: string;
  serverSigningKeyPem?: string;
  signupInviteCode?: string;
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
  resendApiKey?: string;
  emailFrom: string;
  oauth: {
    google?: { clientId: string; clientSecret: string };
  };
  s3: {
    endpoint?: string;
    region: string;
    bucket?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    forcePathStyle: boolean;
  };
  langfuse?: {
    publicKey: string;
    secretKey: string;
    baseUrl?: string;
    environment: string;
  };
  searxng: {
    enabled: boolean;
    url?: string;
  };
  openSandbox?: OpenSandboxNodeConfig & {
    nodes?: OpenSandboxNodeConfig[];
  };
  workspaceQuotaBytes: number;
  redisUrl?: string;
  desktopServerUrl: string;
  freeModel?: {
    label: string;
    provider: "openai" | "anthropic" | "google" | "openai_compatible";
    baseUrl: string | null;
    apiKey: string;
    modelId: string;
    supportsVision: boolean;
    contextWindow: number | null;
    reasoningLevels: Array<
      "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    > | null;
    dailyTokens: number;
    maxConcurrency: number;
  };
}

function parseBaseUrl(value: string | undefined, port: number): string {
  const fallback = `http://localhost:${port}`;
  if (!value) return fallback;
  const parsed = new URL(value);
  return parsed.toString().replace(/\/$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid server configuration: ${details}`);
  }
  const raw = parsed.data;
  const publicBaseUrl = parseBaseUrl(raw.OVO_PUBLIC_BASE_URL, raw.PORT);
  const isProduction = raw.NODE_ENV === "production";

  const betterAuthSecret =
    raw.BETTER_AUTH_SECRET ??
    "dev-only-insecure-better-auth-secret-change-me-0000000000";

  const langfuse =
    raw.LANGFUSE_PUBLIC_KEY && raw.LANGFUSE_SECRET_KEY
      ? {
          publicKey: raw.LANGFUSE_PUBLIC_KEY,
          secretKey: raw.LANGFUSE_SECRET_KEY,
          baseUrl: raw.LANGFUSE_BASE_URL,
          environment:
            raw.OVO_LANGFUSE_ENVIRONMENT ??
            (isProduction ? "production" : "development"),
        }
      : undefined;

  const defaultUseServerProxy =
    raw.OVO_OPENSANDBOX_USE_SERVER_PROXY !== undefined
      ? ["1", "true", "yes", "on"].includes(
          raw.OVO_OPENSANDBOX_USE_SERVER_PROXY.trim().toLowerCase(),
        )
      : undefined;

  const parseSandboxNodes = (): OpenSandboxNodeConfig[] => {
    if (raw.OVO_OPENSANDBOX_NODES) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(raw.OVO_OPENSANDBOX_NODES);
      } catch {
        throw new Error("Invalid OVO_OPENSANDBOX_NODES: must be valid JSON array");
      }
      const checked = z.array(openSandboxNodeEnvSchema).min(1).safeParse(decoded);
      if (!checked.success) {
        const msg = checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
        throw new Error(`Invalid OVO_OPENSANDBOX_NODES: ${msg}`);
      }
      const seenIds = new Set<string>();
      return checked.data.map((item) => {
        if (seenIds.has(item.id)) {
          throw new Error(`Invalid OVO_OPENSANDBOX_NODES: duplicate node id "${item.id}"`);
        }
        seenIds.add(item.id);
        return {
          id: item.id,
          domain: item.domain,
          apiKey: item.apiKey ?? raw.OVO_OPENSANDBOX_API_KEY,
          image: item.image ?? raw.OVO_OPENSANDBOX_IMAGE ?? "ubuntu:24.04",
          maxActive: item.maxActive ?? raw.OVO_OPENSANDBOX_MAX_ACTIVE,
          timeoutSeconds: item.timeoutSeconds ?? raw.OVO_OPENSANDBOX_TIMEOUT_SECONDS,
          warmTtlSeconds: item.warmTtlSeconds ?? raw.OVO_OPENSANDBOX_WARM_TTL_SECONDS,
          useServerProxy:
            item.useServerProxy ??
            defaultUseServerProxy ??
            item.domain.trim().toLowerCase().startsWith("https://"),
          cpu: item.cpu ?? raw.OVO_OPENSANDBOX_CPU ?? "1",
          memory: item.memory ?? raw.OVO_OPENSANDBOX_MEMORY ?? "1Gi",
          cfAccessClientId: item.cfAccessClientId ?? raw.OVO_OPENSANDBOX_CF_ACCESS_CLIENT_ID,
          cfAccessClientSecret:
            item.cfAccessClientSecret ?? raw.OVO_OPENSANDBOX_CF_ACCESS_CLIENT_SECRET,
        };
      });
    }
    if (!raw.OVO_OPENSANDBOX_DOMAIN) return [];
    return [
      {
        id: "default",
        domain: raw.OVO_OPENSANDBOX_DOMAIN,
        apiKey: raw.OVO_OPENSANDBOX_API_KEY,
        image: raw.OVO_OPENSANDBOX_IMAGE ?? "ubuntu:24.04",
        maxActive: raw.OVO_OPENSANDBOX_MAX_ACTIVE,
        timeoutSeconds: raw.OVO_OPENSANDBOX_TIMEOUT_SECONDS,
        warmTtlSeconds: raw.OVO_OPENSANDBOX_WARM_TTL_SECONDS,
        useServerProxy:
          defaultUseServerProxy ??
          raw.OVO_OPENSANDBOX_DOMAIN.trim().toLowerCase().startsWith("https://"),
        cpu: raw.OVO_OPENSANDBOX_CPU ?? "1",
        memory: raw.OVO_OPENSANDBOX_MEMORY ?? "1Gi",
        cfAccessClientId: raw.OVO_OPENSANDBOX_CF_ACCESS_CLIENT_ID,
        cfAccessClientSecret: raw.OVO_OPENSANDBOX_CF_ACCESS_CLIENT_SECRET,
      },
    ];
  };

  const sandboxNodes = parseSandboxNodes();
  const primarySandbox = sandboxNodes[0];
  const totalMaxActive = sandboxNodes.some((n) => n.maxActive <= 0)
    ? 0
    : sandboxNodes.reduce((sum, n) => sum + n.maxActive, 0);
  const openSandbox = primarySandbox
    ? {
        ...primarySandbox,
        maxActive: totalMaxActive,
        nodes: sandboxNodes,
      }
    : undefined;

  const google =
    raw.GOOGLE_CLIENT_ID && raw.GOOGLE_CLIENT_SECRET
      ? {
          clientId: raw.GOOGLE_CLIENT_ID,
          clientSecret: raw.GOOGLE_CLIENT_SECRET,
        }
      : undefined;
  if (
    raw.NODE_ENV !== "test" &&
    (!raw.S3_BUCKET || !raw.S3_ACCESS_KEY_ID || !raw.S3_SECRET_ACCESS_KEY)
  ) {
    throw new Error(
      "Missing required S3 configuration: S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required.",
    );
  }
  if (raw.NODE_ENV !== "test" && !raw.REDIS_URL) {
    throw new Error(
      "Missing required Redis configuration: REDIS_URL is required.",
    );
  }

  const VALID_REASONING_TIERS = new Set([
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  const freeModel = (() => {
    if (!raw.OVO_FREE_MODEL_ENABLED) return undefined;
    if (!raw.OVO_FREE_MODEL_API_KEY || !raw.OVO_FREE_MODEL_ID) return undefined;
    if (
      raw.OVO_FREE_MODEL_PROVIDER === "openai_compatible" &&
      !raw.OVO_FREE_MODEL_BASE_URL
    ) {
      return undefined;
    }
    const parsedCtx = raw.OVO_FREE_MODEL_CONTEXT_WINDOW
      ? Number.parseInt(raw.OVO_FREE_MODEL_CONTEXT_WINDOW, 10)
      : NaN;
    const levels = raw.OVO_FREE_MODEL_REASONING_LEVELS
      ? raw.OVO_FREE_MODEL_REASONING_LEVELS.split(",")
          .map((item) => item.trim().toLowerCase())
          .filter((item): item is "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" =>
            VALID_REASONING_TIERS.has(item),
          )
      : [];
    return {
      label: raw.OVO_FREE_MODEL_LABEL ?? "OvO Free",
      provider: raw.OVO_FREE_MODEL_PROVIDER,
      baseUrl: raw.OVO_FREE_MODEL_BASE_URL ?? null,
      apiKey: raw.OVO_FREE_MODEL_API_KEY,
      modelId: raw.OVO_FREE_MODEL_ID,
      supportsVision: raw.OVO_FREE_MODEL_SUPPORTS_VISION,
      contextWindow: Number.isFinite(parsedCtx) && parsedCtx > 0 ? parsedCtx : null,
      reasoningLevels: levels.length > 0 ? Array.from(new Set(levels)) : null,
      dailyTokens: raw.OVO_FREE_MODEL_DAILY_TOKENS,
      maxConcurrency: raw.OVO_FREE_MODEL_MAX_CONCURRENCY,
    };
  })();

  return {
    nodeEnv: raw.NODE_ENV,
    isProduction,
    port: raw.PORT,
    host: raw.HOST,
    publicBaseUrl,
    logLevel: raw.OVO_LOG_LEVEL,
    trustProxy: raw.OVO_TRUST_PROXY,
    databaseUrl: raw.DATABASE_URL,
    betterAuthSecret,
    encryptionKey: raw.OVO_ENCRYPTION_KEY,
    serverSigningKeyPem: raw.OVO_SERVER_SIGNING_KEY_PEM,
    signupInviteCode: raw.OVO_SIGNUP_INVITE_CODE,
    turnstileSiteKey: raw.OVO_TURNSTILE_SITE_KEY,
    turnstileSecretKey: raw.OVO_TURNSTILE_SECRET_KEY,
    resendApiKey: raw.OVO_RESEND_API_KEY,
    emailFrom: raw.OVO_EMAIL_FROM,
    oauth: { google },
    s3: {
      endpoint: raw.S3_ENDPOINT,
      region: raw.S3_REGION,
      bucket: raw.S3_BUCKET,
      accessKeyId: raw.S3_ACCESS_KEY_ID,
      secretAccessKey: raw.S3_SECRET_ACCESS_KEY,
      forcePathStyle: raw.S3_FORCE_PATH_STYLE,
    },
    langfuse,
    searxng: {
      enabled: raw.OVO_SEARXNG_ENABLED,
      url: raw.OVO_SEARXNG_URL,
    },
    openSandbox,
    workspaceQuotaBytes: raw.OVO_WORKSPACE_QUOTA_MB * 1024 * 1024,
    redisUrl: raw.REDIS_URL,
    desktopServerUrl: parseBaseUrl(
      raw.OVO_DESKTOP_SERVER_URL ?? raw.OVO_PUBLIC_BASE_URL,
      raw.PORT,
    ),
    freeModel,
  };
}

export const config: AppConfig = loadConfig();
