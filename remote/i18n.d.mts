export type Language = 'en' | 'zh-CN'
export function t(source: string, ...values: unknown[]): string
export function localizedError(
  format: () => string,
  options?: ErrorOptions,
): Error & { format: () => string }
export function messageText(value: string | Error | (() => string)): string
export function language(): Language
export function normalizeLanguage(value: unknown): Language
export function languageMenu(menu: HTMLSelectElement, value?: Language): HTMLSelectElement
export function setLanguage(value: unknown, remember?: boolean): boolean
export function bindLanguage(
  desktopMessages?: Record<string, string>,
  warn?: (text: string) => void,
): void
export function onLanguageChange(update: () => void): () => boolean
