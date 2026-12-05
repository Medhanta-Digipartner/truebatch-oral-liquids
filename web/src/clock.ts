// Server "now": a simulated plant's server clock may differ from the browser's; the offset follows it. Business times
// on the screens (due, overdue, time left, today) count from serverNow(); elapsed-time timers keep Date.now().
let offset = 0;
export function setServerTime(iso: string | undefined) { const t = iso ? Date.parse(iso) : NaN; if (!Number.isNaN(t)) offset = t - Date.now(); }
export const serverNowMs = () => Date.now() + offset;
export const serverNow = () => new Date(serverNowMs());
