export {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  createTranslator,
  getLocaleDescriptor,
  getMessages,
  normalizeLocale,
} from "./src/i18n.ts";

export { EN_LOCALE, EN_MESSAGES } from "./src/locales/en.ts";
export { ZH_CN_LOCALE, ZH_CN_MESSAGES } from "./src/locales/zh-CN.ts";
export { ZH_TW_LOCALE, ZH_TW_MESSAGES } from "./src/locales/zh-TW.ts";

export type {
  LocaleCode,
  LocaleDescriptor,
  LocaleMessages,
  MessageKey,
  TranslationVars,
  Translator,
} from "./src/types.ts";
