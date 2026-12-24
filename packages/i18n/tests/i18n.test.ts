import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LOCALE,
  EN_MESSAGES,
  SUPPORTED_LOCALES,
  ZH_CN_MESSAGES,
  ZH_TW_MESSAGES,
  createTranslator,
  getLocaleDescriptor,
  getMessages,
  normalizeLocale,
  type MessageKey,
} from "../index.ts";

function extractPlaceholders(template: string): string[] {
  const matches = template.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g);
  return [...matches].map((m) => m[1] ?? "").sort();
}

describe("locale descriptors and normalization", () => {
  test("exposes explicit descriptors for en, zh-CN, and zh-TW", () => {
    expect(DEFAULT_LOCALE).toBe("en");
    expect(SUPPORTED_LOCALES.map((d) => d.code)).toEqual(["en", "zh-CN", "zh-TW"]);

    for (const descriptor of SUPPORTED_LOCALES) {
      expect(descriptor.name.length).toBeGreaterThan(0);
      expect(descriptor.nativeName.length).toBeGreaterThan(0);
      expect(descriptor.direction).toBe("ltr");
      expect(getLocaleDescriptor(descriptor.code)).toEqual(descriptor);
    }
  });

  test("normalizes locale variants and falls back to DEFAULT_LOCALE", () => {
    expect(normalizeLocale(undefined)).toBe("en");
    expect(normalizeLocale("")).toBe("en");
    expect(normalizeLocale("fr-FR")).toBe("en");
    expect(normalizeLocale("en")).toBe("en");
    expect(normalizeLocale("en-US")).toBe("en");
    expect(normalizeLocale("en_GB.UTF-8")).toBe("en");
    expect(normalizeLocale("zh")).toBe("zh-CN");
    expect(normalizeLocale("zh-Hans")).toBe("zh-CN");
    expect(normalizeLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(normalizeLocale("zh-cn")).toBe("zh-CN");
    expect(normalizeLocale("zh_CN.UTF-8")).toBe("zh-CN");
    expect(normalizeLocale("zh-SG")).toBe("zh-CN");
    expect(normalizeLocale("zh-Hant")).toBe("zh-TW");
    expect(normalizeLocale("zh-Hant-TW")).toBe("zh-TW");
    expect(normalizeLocale("zh-tw")).toBe("zh-TW");
    expect(normalizeLocale("zh-hk")).toBe("zh-TW");
    expect(normalizeLocale("zh_TW.UTF-8@euro")).toBe("zh-TW");
  });
});

describe("message parity and translator", () => {
  test("maintains 100% key and placeholder parity across en, zh-CN, and zh-TW", () => {
    const enKeys = Object.keys(EN_MESSAGES).sort();
    const zhCnKeys = Object.keys(ZH_CN_MESSAGES).sort();
    const zhTwKeys = Object.keys(ZH_TW_MESSAGES).sort();

    expect(zhCnKeys).toEqual(enKeys);
    expect(zhTwKeys).toEqual(enKeys);
    expect(getMessages("en")).toBe(EN_MESSAGES);
    expect(getMessages("zh-CN")).toBe(ZH_CN_MESSAGES);
    expect(getMessages("zh-TW")).toBe(ZH_TW_MESSAGES);

    for (const key of enKeys as MessageKey[]) {
      expect(EN_MESSAGES[key].length).toBeGreaterThan(0);
      expect(ZH_CN_MESSAGES[key].length).toBeGreaterThan(0);
      expect(ZH_TW_MESSAGES[key].length).toBeGreaterThan(0);

      const enVars = extractPlaceholders(EN_MESSAGES[key]);
      expect(extractPlaceholders(ZH_CN_MESSAGES[key])).toEqual(enVars);
      expect(extractPlaceholders(ZH_TW_MESSAGES[key])).toEqual(enVars);
    }
  });

  test("interpolates variables safely and supports fallback", () => {
    const en = createTranslator("en-US");
    expect(en.locale).toBe("en");
    expect(en.t("backend.started", { url: "http://127.0.0.1:4321", pid: 42 })).toBe(
      "Backend started at http://127.0.0.1:4321 (pid 42).",
    );
    expect(en.t("command.unknown", { command: "$&" })).toBe('Unknown command "$&".');
    expect(en.t("auth.loggedOut")).toBe("Signed out from {{provider}}.");

    const zhCn = createTranslator("zh-hans");
    expect(zhCn.locale).toBe("zh-CN");
    expect(zhCn.descriptor.nativeName).toBe("简体中文");
    expect(zhCn.t("mode.readOnly")).toBe("只读");
    expect(zhCn.t("error.timeout", { ms: 5000 })).toBe("操作在 5000 毫秒后超时。");

    const zhTw = createTranslator("zh-HK");
    expect(zhTw.locale).toBe("zh-TW");
    expect(zhTw.descriptor.nativeName).toBe("繁體中文");
    expect(zhTw.t("mode.readOnly")).toBe("唯讀");
    expect(zhTw.t("error.timeout", { ms: 5000 })).toBe("操作於 5000 毫秒後逾時。");

    const fallback = createTranslator("ja-JP");
    expect(fallback.locale).toBe("en");
    expect(fallback.t("error.cancelled")).toBe("Operation cancelled.");
    expect(fallback.t("nonexistent.key" as MessageKey)).toBe("nonexistent.key");
  });
});
