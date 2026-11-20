import type { UpgradePreviewResponse } from '@pixel-ai-office/shared'

/** 部門分工升級預覽的假資料（#89）：舊公司 11 個 agent → 新版 16 個 */
export function upgradePreview(over: Partial<UpgradePreviewResponse> = {}): UpgradePreviewResponse {
  return {
    companyId: 'a',
    companyName: '公司a',
    state: 'available',
    companyVersion: null,
    templateVersion: 'cfg-new',
    baseline: 'v1-11-agents',
    agentsBefore: 11,
    agentsAfter: 16,
    agents: {
      added: [
        {
          id: 'architect',
          name: '架構師',
          departmentId: 'planning',
          departmentName: '規劃',
          toolProfile: 'architecture',
        },
      ],
      removed: [
        {
          id: 'planning-1',
          name: '規劃',
          departmentId: 'planning',
          departmentName: '規劃',
          toolProfile: 'planning',
        },
      ],
      renamed: [],
      moved: [],
    },
    toolProfiles: { added: ['architecture'], removed: [], changed: ['planning'], agents: [] },
    deliverableFormats: { added: ['architecture-doc', 'schedule'], removed: [] },
    gates: {
      before: [
        {
          flowId: 'requirement-to-plan',
          flowName: '圖 1',
          nodeId: 'confirm-plan',
          label: '使用者確認規劃',
        },
      ],
      after: [
        {
          flowId: 'requirement-to-plan',
          flowName: '圖 1',
          nodeId: 'confirm-architecture',
          label: '使用者核准架構文件',
        },
      ],
      added: ['使用者核准架構文件'],
      removed: ['使用者確認規劃'],
    },
    flows: [],
    seats: [
      {
        departmentId: 'development',
        departmentName: '開發',
        seatsBefore: 3,
        seatsAfter: 3,
        agentsBefore: 1,
        agentsAfter: 3,
      },
    ],
    prompts: { added: ['prompts/architect.md'], removed: [], updated: ['prompts/planning.md'] },
    customised: true,
    customisations: [
      {
        kind: 'agent-name',
        target: 'pm-1',
        detail: 'agent「阿明經理」（pm-1）的名稱',
        preserved: true,
        reason: null,
      },
      {
        kind: 'file',
        target: 'layout.json',
        detail: '你改過的辦公室格局（layout.json）',
        preserved: false,
        reason: '整份換新',
      },
    ],
    conflicts: [
      {
        kind: 'file',
        target: 'layout.json',
        detail: '你改過的辦公室格局（layout.json）',
        preserved: false,
        reason: '整份換新',
      },
    ],
    blockers: { ok: true, reasons: [], runs: [], cases: [] },
    rollback: { available: false, backupId: null, createdAt: null, toVersion: null },
    ...over,
  }
}
