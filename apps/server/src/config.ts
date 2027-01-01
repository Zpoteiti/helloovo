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

  OVO_OPENSANDBOX_NODES: optionalString,
  OVO_OPENSANDBOX_API_KEY: optionalString,
  OVO_OPENSANDBOX_IMAGE: optionalString,
  OVO_OPENSANDBOX_TIMEOUT_SECONDS: numberFromEnv(600).pipe(z.number().int().min(60)),
  OVO_OPENSANDBOX_WARM_TTL_SECONDS: numberFromEnv(300).pipe(z.number().int().min(0)),
  OVO_OPENSANDBOX_DAILY_SECONDS: numberFromEnv(0).pipe(z.number().int().min(0).max(8640000)),
  OVO_OPENSANDBOX_SLEEP_TTL_SECONDS: numberFromEnv(259200).pipe(z.number().int().min(0).max(2592000)),
  OVO_COMPUTER_DISK_MB: emptyToUndefined(z.coerce.number().int().min(1).max(32768).optional()),
  OVO_PERSIST_COMPUTER_HOME: booleanFromEnv.optional(),
  OVO_COMPUTER_HOME_MB: emptyToUndefined(z.coerce.number().int().min(0).max(32768).optional()),
  OVO_OPENSANDBOX_CF_ACCESS_CLIENT_ID: optionalString,
  OVO_OPENSANDBOX_CF_ACCESS_CLIENT_SECRET: optionalString,

  OVO_SEARXNG_URL: optionalString,

  OVO_WORKSPACE_QUOTA_MB: emptyToUndefined(z.coerce.number().int().min(1).optional()),
  REDIS_URL: optionalString,
  OVO_REPLICA_ID: optionalString,
  VAPID_PUBLIC_KEY: optionalString,
  VAPID_PRIVATE_KEY: optionalString,
  VAPID_SUBJECT: optionalString,

  OVO_FREE_MODELS: optionalString,
});

export type RawEnv = z.infer<typeof envSchema>;

export const DEFAULT_OPENSANDBOX_IMAGE = "ghcr.io/zpoteiti/helloovo-sandbox:latest";
export const DEFAULT_FREE_MODEL_DAILY_TOKENS = 1_000_000;
export const DEFAULT_FREE_MODEL_MAX_CONCURRENCY = 1;

export type ReasoningTierName =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface OpenSandboxNodeConfig {
  id: string;
  domain: string;
  apiKey?: string;
  image: string;
  templateId?: string;
  maxActive: number;
  priority: number;
  useServerProxy: boolean;
  cpu: string;
  memory: string;
  disk?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

export interface OpenSandboxConfig {
  dailySeconds: number;
  sleepTtlSeconds: number;
  timeoutSeconds: number;
  warmTtlSeconds: number;
  maxActive: number;
  nodes: OpenSandboxNodeConfig[];
}

export interface FreeModelConfig {
  id: string;
  supportsVision: boolean;
  contextWindow: number | null;
  reasoningLevels: ReasoningTierName[] | null;
  dailyTokens: number;
  maxConcurrency: number;
}

export interface FreeProviderConfig {
  id: string;
  label: string;
  provider: "openai" | "anthropic" | "google" | "openai_compatible";
  baseUrl: string | null;
  apiKey: string;
  models: FreeModelConfig[];
}

const NODE_ID_RE = /^[a-zA-Z0-9._-]+$/;

const openSandboxNodeEnvSchema = z.object({
  id: z.string().trim().min(1).max(64).regex(NODE_ID_RE, "must match [a-zA-Z0-9._-]+"),
  domain: z
    .string()
    .trim()
    .min(1)
    .refine((value) => {
      try {
        const u = new URL(value);
        return u.protocol === "http:" || u.protocol === "https:";
      } catch {
        return false;
      }
    }, "must be a valid http:// or https:// URL"),
  apiKey: z.string().min(1).optional(),
  image: z.string().min(1).optional(),
  templateId: z.string().trim().min(1).max(128).regex(NODE_ID_RE).optional(),
  maxActive: z.number().int().min(1).default(1),
  priority: z.number().int().min(0).default(0),
  useServerProxy: z.boolean().optional(),
  cpu: z.string().min(1).optional(),
  memory: z.string().min(1).optional(),
  disk: z.string().regex(/^[1-9][0-9]{0,5}(Mi|Gi)$/, "use a positive writable layer size such as 6Gi").optional(),
  cfAccessClientId: z.string().min(1).optional(),
  cfAccessClientSecret: z.string().min(1).optional(),
}).refine(node => !node.templateId || !(node.image || node.cpu || node.memory || node.disk), {
  message: "A Fast Sandbox template defines its image, cpu, memory and disk. Omit these node overrides.",
}).refine(node => !node.templateId || !node.useServerProxy, {
  message: "A Fast Sandbox template requires direct connectivity to the signed ingress endpoint.",
});

const reasoningTierSchema = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const freeModelItemSchema = z.object({
  id: z.string().trim().min(1).max(200),
  supportsVision: z.boolean().default(false),
  contextWindow: z.number().int().positive().max(10_000_000).nullable().default(null),
  reasoningLevels: z
    .array(reasoningTierSchema)
    .transform((items) => (items.length > 0 ? Array.from(new Set(items)) : null))
    .nullable()
    .default(null),
  dailyTokens: z.number().int().min(0).default(DEFAULT_FREE_MODEL_DAILY_TOKENS),
  maxConcurrency: z.number().int().min(0).default(DEFAULT_FREE_MODEL_MAX_CONCURRENCY),
});

const freeProviderEnvSchema = z
  .object({
    id: z.string().trim().min(1).max(64).regex(NODE_ID_RE, "must match [a-zA-Z0-9._-]+"),
    label: z.string().trim().min(1).max(80).default("OvO Free"),
    provider: z
      .enum(["openai", "anthropic", "google", "openai_compatible"])
      .default("openai_compatible"),
    baseUrl: z.string().trim().url().nullable().default(null),
    apiKey: z.string().trim().min(1),
    models: z.array(freeModelItemSchema).min(1),
  })
  .superRefine((val, ctx) => {
    if (val.provider === "openai_compatible" && !val.baseUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message: "baseUrl is required when provider is openai_compatible",
      });
    }
    const seenModels = new Set<string>();
    for (const [idx, model] of val.models.entries()) {
      if (seenModels.has(model.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["models", idx, "id"],
          message: `duplicate model id "${model.id}"`,
        });
      }
      seenModels.add(model.id);
    }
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
    url?: string;
  };
  openSandbox?: OpenSandboxConfig;
  /** One owner budget for files and the current published personal environment. */
  workspaceQuotaBytes: number;
  persistComputerHome: boolean;
  redisUrl?: string;
  replicaId?: string;
  vapid: {
    publicKey?: string;
    privateKey?: string;
    subject?: string;
  };
  desktopServerUrl: string;
  freeModels: FreeProviderConfig[];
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
  // Older deployments may have configured one or both limits. Keep the
  // larger explicit allocation as a single pool until the new setting is set.
  const diskMiB = raw.OVO_COMPUTER_DISK_MB ??
    (Math.max(raw.OVO_WORKSPACE_QUOTA_MB ?? 0, raw.OVO_COMPUTER_HOME_MB ?? 0) || 2048);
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

  const parseSandboxNodes = (): OpenSandboxNodeConfig[] => {
    if (!raw.OVO_OPENSANDBOX_NODES) return [];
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
        image: item.image ?? raw.OVO_OPENSANDBOX_IMAGE ?? DEFAULT_OPENSANDBOX_IMAGE,
        ...(item.templateId && { templateId: item.templateId }),
        maxActive: item.maxActive,
        priority: item.priority,
        useServerProxy:
          item.useServerProxy ?? (!item.templateId && item.domain.toLowerCase().startsWith("https://")),
        cpu: item.cpu ?? "1",
        memory: item.memory ?? "1Gi",
        ...(item.disk && { disk: item.disk }),
        cfAccessClientId: item.cfAccessClientId ?? raw.OVO_OPENSANDBOX_CF_ACCESS_CLIENT_ID,
        cfAccessClientSecret:
          item.cfAccessClientSecret ?? raw.OVO_OPENSANDBOX_CF_ACCESS_CLIENT_SECRET,
      };
    });
  };

  const sandboxNodes = parseSandboxNodes();
  const openSandbox: OpenSandboxConfig | undefined =
    sandboxNodes.length > 0
      ? {
          timeoutSeconds: raw.OVO_OPENSANDBOX_TIMEOUT_SECONDS,
          warmTtlSeconds: raw.OVO_OPENSANDBOX_WARM_TTL_SECONDS,
          dailySeconds: raw.OVO_OPENSANDBOX_DAILY_SECONDS,
          sleepTtlSeconds: raw.OVO_OPENSANDBOX_SLEEP_TTL_SECONDS,
          maxActive: sandboxNodes.reduce((sum, n) => sum + n.maxActive, 0),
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

  const parseFreeModels = (): FreeProviderConfig[] => {
    if (!raw.OVO_FREE_MODELS) return [];
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw.OVO_FREE_MODELS);
    } catch {
      throw new Error("Invalid OVO_FREE_MODELS: must be valid JSON array");
    }
    const checked = z.array(freeProviderEnvSchema).safeParse(decoded);
    if (!checked.success) {
      const msg = checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      throw new Error(`Invalid OVO_FREE_MODELS: ${msg}`);
    }
    const seenIds = new Set<string>();
    return checked.data.map((item) => {
      if (seenIds.has(item.id)) {
        throw new Error(`Invalid OVO_FREE_MODELS: duplicate provider id "${item.id}"`);
      }
      seenIds.add(item.id);
      return item;
    });
  };
  const freeModels = parseFreeModels();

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
      url: raw.OVO_SEARXNG_URL,
    },
    openSandbox,
    workspaceQuotaBytes: diskMiB * 1024 * 1024,
    persistComputerHome: raw.OVO_PERSIST_COMPUTER_HOME ?? (raw.OVO_COMPUTER_HOME_MB !== 0),
    redisUrl: raw.REDIS_URL,
    replicaId: raw.OVO_REPLICA_ID,
    vapid: {
      publicKey: raw.VAPID_PUBLIC_KEY,
      privateKey: raw.VAPID_PRIVATE_KEY,
      subject: raw.VAPID_SUBJECT,
    },
    desktopServerUrl: publicBaseUrl,
    freeModels,
  };
}

export const config: AppConfig = loadConfig();
