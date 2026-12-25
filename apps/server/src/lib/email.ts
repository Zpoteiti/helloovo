import { config } from "../config.js";
import { safeFetch } from "./safe-fetch.js";

export interface EmailMessage {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
}

const RESEND_ENDPOINT = "https://api.resend.com/emails";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function sendEmail(message: EmailMessage): Promise<{ sent: boolean; skipped?: boolean }> {
  const recipients = Array.isArray(message.to) ? message.to : [message.to];
  if (!config.resendApiKey) {
    // Dev fallback: log the email instead of failing. Never log secrets.
    console.info(
      `[email:dev] to=${recipients.join(",")} subject=${JSON.stringify(message.subject)}`,
    );
    if (message.text) console.info(`[email:dev] text=${message.text}`);
    return { sent: false, skipped: true };
  }
  const response = await safeFetch(RESEND_ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.resendApiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: config.emailFrom,
      to: recipients,
      subject: message.subject,
      html: message.html,
      text: message.text,
      reply_to: message.replyTo,
    }),
    timeoutMs: 10_000,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Resend request failed (${response.status}): ${body.slice(0, 200)}`);
  }
  return { sent: true };
}

export function buildActionEmail(params: {
  title: string;
  intro: string;
  actionLabel: string;
  actionUrl: string;
  footer?: string;
}): { html: string; text: string } {
  const safeUrl = escapeHtml(params.actionUrl);
  const intro = escapeHtml(params.intro);
  const title = escapeHtml(params.title);
  const label = escapeHtml(params.actionLabel);
  const footer = escapeHtml(params.footer ?? "If you did not request this, you can ignore this email.");
  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#111">
  <h2>${title}</h2>
  <p>${intro}</p>
  <p><a href="${safeUrl}" style="display:inline-block;padding:10px 16px;background:#111;color:#fff;border-radius:6px;text-decoration:none">${label}</a></p>
  <p style="font-size:12px;color:#666">${footer}</p>
  </body></html>`;
  const text = `${params.title}\n\n${params.intro}\n\n${params.actionLabel}: ${params.actionUrl}\n\n${params.footer ?? ""}`;
  return { html, text };
}

export async function sendVerificationEmail(to: string, name: string, url: string) {
  const { html, text } = buildActionEmail({
    title: "Verify your email",
    intro: `Hi ${name || "there"}, please verify your email address to activate your account.`,
    actionLabel: "Verify email",
    actionUrl: url,
  });
  return sendEmail({ to, subject: "Verify your OvO email", html, text });
}

export async function sendPasswordResetEmail(to: string, name: string, url: string) {
  const { html, text } = buildActionEmail({
    title: "Reset your password",
    intro: `Hi ${name || "there"}, we received a request to reset your OvO password.`,
    actionLabel: "Reset password",
    actionUrl: url,
  });
  return sendEmail({ to, subject: "Reset your OvO password", html, text });
}

export async function sendMagicLinkEmail(to: string, url: string) {
  const { html, text } = buildActionEmail({
    title: "Your OvO sign-in link",
    intro: "Use this one-time link to sign in to OvO.",
    actionLabel: "Sign in",
    actionUrl: url,
  });
  return sendEmail({ to, subject: "Sign in to OvO", html, text });
}
