import MarkdownIt from 'markdown-it'

/**
 * 把 Markdown 轉成「安全的」HTML（文件頁 /companies/:id/docs 用）。
 *
 * 文件內容來自 agent（可能被交接單裡的內容誤導），所以：
 * - 原始 HTML 一律跳脫（html: false）：<script>、<img onerror> 等都變成文字
 * - 連結只允許 http(s)、mailto 與相對路徑（javascript:、data:、vbscript:、file: 都不行）
 * - 圖片一律不顯示成 <img>（避免載入外部資源追蹤），改成連結文字
 * - 外部連結加 rel="noopener noreferrer nofollow"
 * 前端另外再用 DOMPurify 過一次（雙重保險）。
 */

const md = new MarkdownIt({ html: false, linkify: false, typographer: false, breaks: false })

const SAFE_LINK = /^(https?:\/\/|mailto:|#|\/(?!\/)|\.{0,2}\/|[^:]*$)/i

md.validateLink = (url: string): boolean => {
  const u = url.trim()
  return SAFE_LINK.test(u) && !/^\s*(javascript|data|vbscript|file):/i.test(u)
}

md.renderer.rules.image = (tokens, idx) => {
  const t = tokens[idx]!
  const src = String(t.attrGet('src') ?? '')
  const alt = md.utils.escapeHtml(t.content || '圖片')
  return `<span class="md-image">[${alt}：${md.utils.escapeHtml(src)}]</span>`
}

const defaultLinkOpen =
  md.renderer.rules.link_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const t = tokens[idx]!
  const href = String(t.attrGet('href') ?? '')
  if (/^https?:\/\//i.test(href)) {
    t.attrSet('rel', 'noopener noreferrer nofollow')
    t.attrSet('target', '_blank')
  }
  return defaultLinkOpen(tokens, idx, options, env, self)
}

/** 開頭的 front matter（--- … ---，例如 SKILL.md）顯示成 yaml 程式碼區塊，不要被當成標題 */
function fenceFrontMatter(source: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source)
  if (!m) return source
  return `\`\`\`yaml\n${m[1]}\n\`\`\`\n${source.slice(m[0].length)}`
}

export function renderMarkdownSafe(source: string): string {
  return md.render(fenceFrontMatter(source))
}
