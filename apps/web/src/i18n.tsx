import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { type Locale, readLocale, type Translate, translate, writeLocale } from "./i18n-core.ts";

function browserStorage() {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

const I18n = createContext<{ locale: Locale; setLocale: (locale: Locale) => void; t: Translate }>({
  locale: "en",
  setLocale: () => {},
  t: (key, params) => translate("en", key, params),
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState(() => readLocale(browserStorage(), navigator.language));
  const t = useCallback<Translate>((key, params) => translate(locale, key, params), [locale]);
  const setLocale = useCallback((next: Locale) => {
    writeLocale(browserStorage(), next);
    setLocaleState(next);
  }, []);
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);
  return <I18n.Provider value={value}>{children}</I18n.Provider>;
}

export function useI18n() {
  return useContext(I18n);
}
