import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { emailOTP, magicLink, organization } from "better-auth/plugins";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { authSchema } from "../db/schema.js";
import {
  sendEmail,
  sendMagicLinkEmail,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from "../lib/email.js";

const socialProviders: Record<string, { clientId: string; clientSecret: string }> = {};
if (config.oauth.google) socialProviders.google = config.oauth.google;
if (config.oauth.discord) socialProviders.discord = config.oauth.discord;

export const auth = betterAuth({
  appName: "helloovo",
  baseURL: config.publicBaseUrl,
  basePath: "/api/auth",
  secret: config.betterAuthSecret,
  trustedOrigins: [
    new URL(config.publicBaseUrl).origin,
    new URL(config.desktopServerUrl).origin,
  ],
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: authSchema,
    usePlural: true,
    transaction: true,
  }),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    requireEmailVerification: true,
    sendResetPassword: async ({ user, url }) => {
      await sendPasswordResetEmail(user.email, user.name, url);
    },
    onPasswordReset: async ({ user }) => {
      console.info(`[auth] password reset completed for user ${user.id}`);
    },
  },
  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      await sendVerificationEmail(user.email, user.name, url);
    },
  },
  socialProviders,
  plugins: [
    magicLink({
      sendMagicLink: async ({ email, url }) => {
        await sendMagicLinkEmail(email, url);
      },
    }),
    organization({
      allowUserToCreateOrganization: true,
    }),
    emailOTP({
      overrideDefaultEmailVerification: true,
      sendVerificationOnSignUp: true,
      storeOTP: "hashed",
      sendVerificationOTP: async ({ email, otp, type }) => {
        const subject =
          type === "forget-password"
            ? "Your OvO password reset code"
            : type === "sign-in"
              ? "Your OvO sign-in code"
              : "Your OvO verification code";
        await sendEmail({
          to: email,
          subject,
          html: `<p>Your one-time code is <strong style="font-size:20px;letter-spacing:4px">${otp}</strong></p><p>This code expires in 5 minutes.</p>`,
          text: `Your one-time code is ${otp}. It expires in 5 minutes.`,
        });
      },
    }),
  ],
  advanced: {
    useSecureCookies: config.isProduction,
    defaultCookieAttributes: {
      sameSite: "lax",
      httpOnly: true,
    },
  },
});

export type Auth = typeof auth;

export function listConfiguredOAuthProviders(): string[] {
  const providers: string[] = [];
  if (config.oauth.google) providers.push("google");
  if (config.oauth.discord) providers.push("discord");
  return providers;
}
