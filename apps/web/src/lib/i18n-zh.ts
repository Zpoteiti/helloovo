import type { TranslationKey } from "./i18n-en";
import { zhApp } from "./i18n-zh-app";
import { zhCore } from "./i18n-zh-core";

export const zh: Record<TranslationKey, string> = { ...zhCore, ...zhApp };
