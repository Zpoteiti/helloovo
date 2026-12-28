import type { ReactNode } from "react";
import { Link } from "react-router";
import { ArrowLeft } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { OvOLogo } from "../components/Logo";

function LegalShell({
  title,
  updated,
  children,
}: {
  title: string;
  updated: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="min-h-screen bg-bg text-text">
      <header className="border-b border-border bg-surface/70 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between px-4 sm:px-6">
          <Link to="/" className="flex items-center gap-2.5">
            <OvOLogo size={28} />
            <span className="text-sm font-semibold tracking-tight">helloovo</span>
          </Link>
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 text-xs text-muted transition-colors hover:text-text"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t("legal.backHome")}
          </Link>
        </div>
      </header>
      <main className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6">
        <div className="mb-6">
          <h1 className="font-serif text-3xl font-medium tracking-tight text-text sm:text-4xl">
            {title}
          </h1>
          <p className="mt-2 text-xs text-faint">{updated}</p>
        </div>
        <article className="space-y-7 rounded-2xl border border-border bg-surface p-6 sm:p-9">
          {children}
        </article>
      </main>
    </div>
  );
}

function LegalSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="font-serif text-xl font-medium text-text">{title}</h2>
      <div className="mt-2 space-y-2.5 font-serif text-[15px] leading-relaxed text-muted">
        {children}
      </div>
    </section>
  );
}

const privacyEn = [
  {
    title: "Overview",
    body: [
      "helloovo is an open-source managed agents platform. This baseline policy explains what information the hosted service processes, why we process it, and the choices you have. Self-hosted deployments are controlled by their operators, not by helloovo.",
    ],
  },
  {
    title: "Information we process",
    body: [
      "Account data: your name, email address, authentication identifiers, language and timezone preferences, and organization membership.",
      "Content and memory: messages you send to OvO, files in your workspaces, MEMORY.md and SOUL.md notes, and automation prompts you configure.",
      "Device and integration data: device names, capabilities, online status, connected MCP server metadata, and channel bindings you choose to link.",
      "Usage telemetry: token counts, model names, cost estimates, and timestamps recorded so you can inspect usage and budgets.",
    ],
  },
  {
    title: "How we use information",
    body: [
      "We use this data to operate your account, run conversations and automations you request, route requests to model providers you configure, display usage and billing estimates, protect the service from abuse, and maintain security and reliability.",
      "We do not sell personal information, and we do not use your private workspace content for advertising.",
    ],
  },
  {
    title: "Storage and security",
    body: [
      "Provider API keys and secrets are encrypted at rest and are never sent into sandboxes or shown back to the browser after saving. Requests to external services and model providers are validated to reduce SSRF and credential-leak risks.",
      "No internet service can be guaranteed perfectly secure. Use a unique password, protect personal access tokens, and review connected devices and organizations regularly.",
    ],
  },
  {
    title: "Sharing and subprocessors",
    body: [
      "Content is shared only with infrastructure and model providers needed to deliver the features you enable, such as your configured model providers, email delivery, and optional observability services. Organization-shared resources are visible to members of that organization according to your sharing settings.",
    ],
  },
  {
    title: "Retention and your choices",
    body: [
      "You can edit or delete memories, workspaces, devices, credentials, and automations at any time. Deleting a resource removes it from the active service; backups and logs expire on a limited operational schedule. You can permanently delete your account at any time from Settings → Account.",
    ],
  },
  {
    title: "Contact",
    body: [
      "For privacy questions about this deployment, contact the operator at the address published on this site. For the open-source project, use the repository issue tracker.",
    ],
  },
];

const privacyZh = [
  {
    title: "概述",
    body: [
      "helloovo 是一个开源托管智能体平台。本基础隐私政策说明托管服务会处理哪些信息、处理原因以及你可以做出的选择。自托管部署由部署运营者控制，而非 helloovo 项目本身。",
    ],
  },
  {
    title: "我们处理的信息",
    body: [
      "账号数据：你的名字、邮箱地址、认证标识、语言与时区偏好以及组织成员关系。",
      "内容与记忆：你发送给 OvO 的消息、工作区中的文件、MEMORY.md 与 SOUL.md 笔记，以及你配置的自动化提示词。",
      "设备与集成数据：设备名称、能力、在线状态、已连接 MCP 服务器的元数据，以及你主动绑定的渠道。",
      "用量统计：token 数量、模型名称、费用估算与时间戳，用于让你查看用量和预算。",
    ],
  },
  {
    title: "信息的使用方式",
    body: [
      "我们使用这些信息来运行你的账号、执行你请求的对话与自动化、将请求路由到你配置的模型服务商、展示用量与费用估算、防止服务滥用，并维护安全与可靠性。",
      "我们不会出售个人信息，也不会将你的私有工作区内容用于广告。",
    ],
  },
  {
    title: "存储与安全",
    body: [
      "服务商 API Key 与密钥会加密保存，绝不会被发送到沙盒，也不会在保存后回显到浏览器。对外部服务和模型服务商的请求会经过校验，以降低 SSRF 和凭证泄露风险。",
      "没有任何互联网服务可以保证绝对安全。请使用独立密码、妥善保管个人访问令牌，并定期检查已连接设备与组织。",
    ],
  },
  {
    title: "共享与子处理方",
    body: [
      "内容只会在提供你启用功能所必需的范围内，与基础设施和模型服务商共享，例如你配置的模型服务商、邮件发送服务和可选的可观测性服务。组织共享资源会按照你的共享设置对该组织成员可见。",
    ],
  },
  {
    title: "保留期限与你的选择",
    body: [
      "你可以随时编辑或删除记忆、工作区、设备、凭证和自动化。删除资源后，它会从活跃服务中移除；备份与日志会在有限运维周期内过期。你可以随时在“设置 → 账号”中永久删除自己的账号。",
    ],
  },
  {
    title: "联系方式",
    body: [
      "如对本部署有隐私问题，请联系本网站公布的运营者邮箱。关于开源项目本身，请使用仓库的 issue 跟踪器。",
    ],
  },
];

const termsEn = [
  {
    title: "Acceptance of terms",
    body: [
      "By creating an account or using helloovo, you agree to these baseline terms. If you use the service on behalf of an organization, you confirm that you have authority to bind that organization.",
    ],
  },
  {
    title: "The service",
    body: [
      "helloovo provides a unified agent workspace that connects to model providers, devices, MCP servers, files, and messaging channels you choose. Features may change, and some capabilities depend on optional infrastructure or third-party providers.",
    ],
  },
  {
    title: "Your account and responsibilities",
    body: [
      "You are responsible for keeping your credentials and personal access tokens secure, for activity under your account, and for ensuring you have the right to connect the devices, files, and accounts you link. You must follow the terms of any model provider you configure.",
    ],
  },
  {
    title: "Acceptable use",
    body: [
      "Do not use helloovo to violate law, infringe rights, distribute malware, probe or disrupt systems you do not own, or circumvent usage limits or security controls. Automated tools and device exec capabilities must only be used on systems you are authorized to control.",
    ],
  },
  {
    title: "Third-party services and billing",
    body: [
      "Model providers, messaging platforms, and other integrations are governed by their own terms and pricing. You are responsible for charges incurred with providers whose keys you add. Usage estimates shown in helloovo are informational and may differ from provider invoices.",
    ],
  },
  {
    title: "Availability and warranty",
    body: [
      "The service is provided on an as-is and as-available basis without warranties of any kind. We do not guarantee uninterrupted availability, error-free operation, or that outputs from AI models will be accurate or suitable for a particular purpose.",
    ],
  },
  {
    title: "Limitation of liability",
    body: [
      "To the fullest extent permitted by law, the operators of this deployment are not liable for indirect, incidental, special, or consequential damages, or for lost data, profits, or business opportunities arising from your use of the service.",
    ],
  },
  {
    title: "Changes and termination",
    body: [
      "We may update these terms or the service from time to time. Material changes will be reflected by updating the effective date. You may stop using the service at any time, and we may suspend accounts that violate these terms or create security risk.",
    ],
  },
];

const termsZh = [
  {
    title: "条款的接受",
    body: [
      "创建账号或使用 helloovo 即表示你同意本基础条款。如果你代表某个组织使用本服务，则表示你确认有权代表该组织接受条款。",
    ],
  },
  {
    title: "服务说明",
    body: [
      "helloovo 提供一个统一的智能体工作区，可连接你选择的模型服务商、设备、MCP 服务器、文件与消息渠道。功能可能会变化，部分能力依赖可选基础设施或第三方服务商。",
    ],
  },
  {
    title: "账号与你的责任",
    body: [
      "你有责任妥善保管凭证和个人访问令牌，对账号下的活动负责，并确保你有权连接你所绑定的设备、文件与账号。你还需遵守你所配置模型服务商的条款。",
    ],
  },
  {
    title: "可接受的使用方式",
    body: [
      "不得使用 helloovo 违反法律、侵犯他人权利、传播恶意软件、探测或破坏你无权控制的系统，或绕过用量限制与安全控制。自动化工具和设备 exec 能力只能用于你有权控制的系统。",
    ],
  },
  {
    title: "第三方服务与计费",
    body: [
      "模型服务商、消息平台及其他集成受其各自条款和价格约束。你需对添加密钥的服务商产生的费用负责。helloovo 中显示的用量估算仅供参考，可能与服务商账单存在差异。",
    ],
  },
  {
    title: "可用性与保证",
    body: [
      "本服务按“现状”和“可用”基础提供，不附带任何形式的保证。我们不保证服务不中断、无错误，也不保证 AI 模型的输出准确或适合特定用途。",
    ],
  },
  {
    title: "责任限制",
    body: [
      "在法律允许的最大范围内，本部署的运营者不对因使用本服务产生的间接、附带、特殊或后果性损害负责，也不对数据、利润或商业机会损失负责。",
    ],
  },
  {
    title: "变更与终止",
    body: [
      "我们可能不时更新本条款或服务内容，重大变更会通过更新生效日期体现。你可以随时停止使用本服务；对于违反本条款或造成安全风险的账号，我们可能予以暂停。",
    ],
  },
];

export function PrivacyPage() {
  const { t, lang } = useI18n();
  const sections = lang === "zh" ? privacyZh : privacyEn;
  return (
    <LegalShell title={t("legal.privacyTitle")} updated={t("legal.lastUpdated")}>
      {sections.map((section) => (
        <LegalSection key={section.title} title={section.title}>
          {section.body.map((paragraph, index) => (
            <p key={index}>{paragraph}</p>
          ))}
        </LegalSection>
      ))}
    </LegalShell>
  );
}

export function TermsPage() {
  const { t, lang } = useI18n();
  const sections = lang === "zh" ? termsZh : termsEn;
  return (
    <LegalShell title={t("legal.termsTitle")} updated={t("legal.lastUpdated")}>
      {sections.map((section) => (
        <LegalSection key={section.title} title={section.title}>
          {section.body.map((paragraph, index) => (
            <p key={index}>{paragraph}</p>
          ))}
        </LegalSection>
      ))}
    </LegalShell>
  );
}
