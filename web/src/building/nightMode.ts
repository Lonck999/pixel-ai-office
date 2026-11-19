import { formatTaipeiTime } from '@pixel-ai-office/shared'
import type { MorningReport, NightModeStatus } from '@pixel-ai-office/shared'

/** 夜間自動模式的畫面文字（docs/12）；時間一律台灣時間 */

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
  const t = (iso: string | null) => formatTaipeiTime(iso) ?? '?'
  let nextText: string | null = null
  if (s.enabled) {
    nextText = night
      ? `夜間到 ${t(s.currentNight?.end ?? s.nextEnd)}（台灣時間）`
      : s.nextStart
        ? `下一次夜間：${t(s.nextStart)}（台灣時間）開始`
        : null
  }
  return {
    label: !s.enabled ? '夜間自動模式關閉' : night ? '夜間自動' : '白天',
    night,
    windowText: `每天 ${s.start}～${s.end}（${s.timeZone}）`,
    nextText,
    resumeText: s.scheduledResume ? `自動恢復：${t(s.scheduledResume.at)}（台灣時間）` : null,
    noAutoResumeText: s.noAutoResume ? s.noAutoResume.reason : null,
    queuedText:
      s.queuedCount > 0 ? `晚上排著的通知 ${s.queuedCount} 則（${s.end} 晨報一起送）` : null,
    rulesText: night
      ? `夜間：5 小時額度不設暫停線（用完才停），每週額度照樣 ${pauseAtPercent}% 暫停；要你決定的事先等著`
      : `白天：5 小時與每週額度剩 ${pauseAtPercent}% 以下全部暫停，等你恢復`,
  }
}

export function reportTitle(r: MorningReport): string {
  return `${formatTaipeiTime(r.night.start) ?? '?'}～${formatTaipeiTime(r.night.end) ?? '?'} 的晨報`
}

const TELEGRAM_TEXT: Record<MorningReport['telegram']['status'], string> = {
  sent: '已送到 Telegram',
  disabled: 'Telegram 沒開（只在網頁）',
  failed: 'Telegram 送不出去',
}

export function reportTelegramText(r: MorningReport): string {
  return TELEGRAM_TEXT[r.telegram.status]
}
