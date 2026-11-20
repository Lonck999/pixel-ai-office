import { formatTimeInZone, timeZoneLabel } from '@pixel-ai-office/shared'
import type { CriticalAlert, MorningReport, NightModeStatus } from '@pixel-ai-office/shared'

/** 夜間自動模式的畫面文字（docs/12）；時間用夜間模式的時區（PAO_NIGHT_TZ） */

export interface NightModeView {
  /** 「白天」／「夜間自動」／「夜間自動模式關閉」 */
  label: string
  night: boolean
  /** 「每天 23:00～09:00（Asia/Taipei）」 */
  windowText: string
  /** 下一次換時段 */
  nextText: string | null
  /** 「自動恢復：11/21 03:01（台灣時間）」 */
  resumeText: string | null
  /** 這次暫停為什麼不自動恢復 */
  noAutoResumeText: string | null
  /** 「晚上排著的通知 3 則（09:00 晨報一起送）」 */
  queuedText: string | null
  /** 額度規則說明 */
  rulesText: string
}

export function nightModeView(
  s: NightModeStatus | null,
  pauseAtPercent = 20,
): NightModeView | null {
  if (!s) return null
  const night = s.mode === 'night'
  const t = (iso: string | null) => formatTimeInZone(iso, s.timeZone) ?? '?'
  const zone = timeZoneLabel(s.timeZone)
  let nextText: string | null = null
  if (s.enabled) {
    nextText = night
      ? `夜間到 ${t(s.currentNight?.end ?? s.nextEnd)}（${zone}）`
      : s.nextStart
        ? `下一次夜間：${t(s.nextStart)}（${zone}）開始`
        : null
  }
  return {
    label: !s.enabled ? '夜間自動模式關閉' : night ? '夜間自動' : '白天',
    night,
    windowText: `每天 ${s.start}～${s.end}（${s.timeZone}）`,
    nextText,
    resumeText: s.scheduledResume ? `自動恢復：${t(s.scheduledResume.at)}（${zone}）` : null,
    noAutoResumeText: s.noAutoResume ? s.noAutoResume.reason : null,
    queuedText:
      s.queuedCount > 0 ? `晚上排著的通知 ${s.queuedCount} 則（${s.end} 晨報一起送）` : null,
    rulesText: night
      ? `夜間：5 小時額度不設暫停線（用完才停），每週額度照樣 ${pauseAtPercent}% 暫停；要你決定的事先等著`
      : `白天：5 小時與每週額度剩 ${pauseAtPercent}% 以下全部暫停，等你恢復`,
  }
}

/** 晨報標題（用晨報自己的時區；舊的晨報沒有時區就是台灣時間） */
export function reportTitle(r: MorningReport): string {
  const tz = r.timeZone ?? 'Asia/Taipei'
  return `${formatTimeInZone(r.night.start, tz) ?? '?'}～${formatTimeInZone(r.night.end, tz) ?? '?'}（${timeZoneLabel(tz)}）的晨報`
}

const TELEGRAM_TEXT: Record<MorningReport['telegram']['status'], string> = {
  sent: '已送到 Telegram',
  disabled: 'Telegram 沒開（只在網頁）',
  failed: 'Telegram 送不出去',
}

export function reportTelegramText(r: MorningReport): string {
  return TELEGRAM_TEXT[r.telegram.status]
}

/* ───────── 重大失敗橫幅 ───────── */

const ALERT_KIND_TEXT: Record<CriticalAlert['kind'], string> = {
  'container-down': '公司容器掛了或連不到',
  'repeated-failures': '工作一直失敗',
  'runner-crash-loop': 'agent runner 一直當掉',
  'persist-failed': '平台存不了狀態',
}

const DELIVERY_TEXT: Record<CriticalAlert['delivery'], string> = {
  telegram: '已送 Telegram',
  deduped: '60 分鐘內通知過，這次沒送 Telegram',
  'telegram-off': 'Telegram 沒開',
  'morning-only': '只寫進晨報（PAO_CRITICAL_ALERTS=morning）',
}

export interface CriticalAlertView {
  id: string
  title: string
  reason: string
  action: string
  meta: string
}

/** 還沒按「知道了」的重大失敗（新的在前） */
export function criticalAlertViews(
  s: NightModeStatus | null,
  dismissed: ReadonlySet<string> = new Set(),
): CriticalAlertView[] {
  if (!s?.criticalAlerts) return []
  return s.criticalAlerts
    .filter((a) => !dismissed.has(a.id))
    .map((a) => ({
      id: a.id,
      title: `${ALERT_KIND_TEXT[a.kind]}${a.companyName ? `（${a.companyName}）` : ''}`,
      reason: a.reason,
      action: a.action,
      meta: `${formatTimeInZone(a.at, s.timeZone) ?? '?'}（${timeZoneLabel(s.timeZone)}）${a.night ? '・夜間' : ''}・${DELIVERY_TEXT[a.delivery]}`,
    }))
}
