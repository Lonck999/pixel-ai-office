import DOMPurify from 'dompurify'

/**
 * 後端已經把 Markdown 轉成安全的 HTML（原始 HTML 跳脫、只允許安全的連結）；
 * 這裡再用 DOMPurify 過一次（雙重保險），只留文件用得到的標籤。
 */
export function safeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'p',
      'br',
      'hr',
      'ul',
      'ol',
      'li',
      'strong',
      'em',
      'code',
      'pre',
      'blockquote',
      'a',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'span',
      's',
    ],
    ALLOWED_ATTR: ['href', 'rel', 'target', 'class'],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#|\/(?!\/)|\.{0,2}\/|[^:]*$)/i,
  })
}
