import { EN_LOCALE, EN_MESSAGES } from "./locales/en.ts";
import { ZH_CN_LOCALE, ZH_CN_MESSAGES } from "./locales/zh-CN.ts";
import { ZH_TW_LOCALE, ZH_TW_MESSAGES } from "./locales/zh-TW.ts";
import type {
  LocaleCode,
  LocaleDescriptor,
  LocaleMessages,
  MessageKey,
  TranslationVars,
  Translator,
} from "./types.ts";

export const DEFAULT_LOCALE: LocaleCode = "en";

export const SUPPORTED_LOCALES: readonly LocaleDescriptor[] = [
  EN_LOCALE,
  ZH_CN_LOCALE,
  ZH_TW_LOCALE,
];

const LOCALE_DESCRIPTORS: Readonly<Record<LocaleCode, LocaleDescriptor>> = {
  en: EN_LOCALE,
  "zh-CN": ZH_CN_LOCALE,
  "zh-TW": ZH_TW_LOCALE,
};

const LOCALE_MESSAGES: Readonly<Record<LocaleCode, LocaleMessages>> = {
  en: EN_MESSAGES,
  "zh-CN": ZH_CN_MESSAGES,
  "zh-TW": ZH_TW_MESSAGES,
};

const INTERPOLATION_PATTERN = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/**
 * Normalize an arbitrary locale tag (including POSIX forms like `zh_CN.UTF-8`)
 * to one of the supported locales, falling back to `DEFAULT_LOCALE`.
 */
export function normalizeLocale(input: string | undefined): LocaleCode {
  if (input === undefined) {
    return DEFAULT_LOCALE;
  }

  const withoutModifier = input.trim().split("@")[0] ?? "";
  const withoutCodeset = withoutModifier.split(".")[0] ?? "";
  const tag = withoutCodeset.replace(/_/g, "-").toLowerCase();

  if (tag.length === 0) {
    return DEFAULT_LOCALE;
  }

  if (
    tag === "zh-tw" ||
    tag === "zh-hk" ||
    tag === "zh-mo" ||
    tag === "zh-hant" ||
    tag.startsWith("zh-hant-")
  ) {
    return "zh-TW";
  }

  if (
    tag === "zh" ||
    tag === "zh-cn" ||
    tag === "zh-sg" ||
    tag === "zh-hans" ||
    tag.startsWith("zh-hans-")
  ) {
    return "zh-CN";
  }

  if (tag === "en" || tag.startsWith("en-")) {
    return "en";
  }

  return DEFAULT_LOCALE;
}

/**
 * Return descriptor metadata for a supported locale code.
 */
export function getLocaleDescriptor(locale: LocaleCode): LocaleDescriptor {
  return LOCALE_DESCRIPTORS[locale];
}

/**
 * Return the full typed message table for a supported locale code.
 */
export function getMessages(locale: LocaleCode): LocaleMessages {
  return LOCALE_MESSAGES[locale];
}

/**
 * Create a translator bound to the normalized locale with `{{var}}`
 * interpolation and fallback to English for missing entries.
 */
export function createTranslator(locale?: string | LocaleCode): Translator {
  const resolved = normalizeLocale(locale);
  const descriptor = LOCALE_DESCRIPTORS[resolved];
  const messages = LOCALE_MESSAGES[resolved];

  return {
    locale: resolved,
    descriptor,
    t(key: MessageKey, vars?: TranslationVars): string {
      const template = Object.hasOwn(messages, key)
        ? messages[key]
        : Object.hasOwn(EN_MESSAGES, key)
          ? EN_MESSAGES[key]
          : String(key);

      if (!vars) {
        return template;
      }

      return template.replace(INTERPOLATION_PATTERN, (match, name: string) => {
        if (!Object.hasOwn(vars, name)) {
          return match;
        }
        return String(vars[name]);
      });
    },
  };
}
