import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";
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
  const [locale, setLocale] = useState(() => readLocale(browserStorage(), navigator.language));
  const t = useCallback<Translate>((key, params) => translate(locale, key, params), [locale]);
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  return (
    <I18n.Provider
      value={{
        locale,
        setLocale: (next) => {
          writeLocale(browserStorage(), next);
          setLocale(next);
        },
        t,
      }}
    >
      {children}
    </I18n.Provider>
  );
}

export function useI18n() {
  return useContext(I18n);
}
