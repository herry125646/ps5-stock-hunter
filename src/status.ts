import type { Status } from './types';

export const STATUS_LABEL: Record<Status, string> = {
  IN_STOCK: '有貨，可直接購買',
  OUT_OF_STOCK: '缺貨',
  RESTOCKING: '售完補貨中',
  NOTIFY_ME: '可訂購時通知我',
  PREORDER_UPCOMING: '預購中（尚未開放）',
  PREORDER_OPEN: '已開放預購',
  NOT_FOUND: '商品頁面不存在',
  SITE_ERROR: '網站暫時無法讀取',
  BLOCKED: '被網站限制或要求驗證',
  UNKNOWN: '無法確認（待確認）',
};

/** 可以下單的狀態 → 會觸發補貨通知 */
export const BUYABLE: ReadonlySet<Status> = new Set<Status>(['IN_STOCK', 'PREORDER_OPEN']);

/** 確定「不能買」的狀態 */
export const NOT_BUYABLE: ReadonlySet<Status> = new Set<Status>([
  'OUT_OF_STOCK', 'RESTOCKING', 'NOTIFY_ME', 'PREORDER_UPCOMING',
]);

/** 無法下結論的狀態：不能拿來判斷「缺貨」，也不會打斷補貨期間 */
export function isIndeterminate(s: Status): boolean {
  return !BUYABLE.has(s) && !NOT_BUYABLE.has(s);
}

/** 儀表板顏色：green 有貨 / red 缺貨 / orange 待確認 / gray 無法連線 */
export function statusColor(s: Status): 'green' | 'red' | 'orange' | 'gray' {
  if (BUYABLE.has(s)) return 'green';
  if (NOT_BUYABLE.has(s)) return 'red';
  if (s === 'UNKNOWN') return 'orange';
  return 'gray';
}
