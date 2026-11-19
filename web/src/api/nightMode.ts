import type {
  MorningReport,
  MorningReportListResponse,
  NightModeStatus,
  NightModeStatusResponse,
} from '@pixel-ai-office/shared'
import { request } from './companies'

/** 夜間自動模式 API（docs/12_夜間自動模式說明.md） */

export async function getNightMode(): Promise<NightModeStatus> {
  return (await request<NightModeStatusResponse>('GET', '/api/night-mode')).nightMode
}

export async function listMorningReports(): Promise<MorningReport[]> {
  return (await request<MorningReportListResponse>('GET', '/api/night-mode/reports')).reports
}
