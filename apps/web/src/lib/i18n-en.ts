import { enApp } from "./i18n-en-app";
import { enCore } from "./i18n-en-core";

export const en = { ...enCore, ...enApp } as const;

export type TranslationKey = keyof typeof en;
