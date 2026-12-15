/* Tiny dependency-free logger with colours in dev. */
const useColor = process.stdout.isTTY && process.env.NODE_ENV !== 'production';
const c = (code: number, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const ts = () => new Date().toISOString().slice(11, 19);
const quiet = () => process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';

export const log = {
  info(msg: string, ...rest: unknown[]) {
    if (!quiet()) console.log(`${c(90, ts())} ${c(36, 'info')} ${msg}`, ...rest);
  },
  ok(msg: string, ...rest: unknown[]) {
    if (!quiet()) console.log(`${c(90, ts())} ${c(32, ' ok ')} ${msg}`, ...rest);
  },
  warn(msg: string, ...rest: unknown[]) {
    if (!quiet()) console.warn(`${c(90, ts())} ${c(33, 'warn')} ${msg}`, ...rest);
  },
  error(msg: string, ...rest: unknown[]) {
    console.error(`${c(90, ts())} ${c(31, 'fail')} ${msg}`, ...rest);
  },
};
