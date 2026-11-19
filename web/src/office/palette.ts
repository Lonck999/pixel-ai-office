/**
 * 部門顏色（名牌、區域地板淡色、清單上的色點）。已知部門用固定顏色，
 * 新增的部門依 id 算一個顏色，所以加部門不用改程式。
 */
const KNOWN: Record<string, string> = {
  pm: '#e0a526',
  requirements: '#d9634c',
  planning: '#4c8fd9',
  research: '#3fae7a',
  design: '#c35bd1',
  skills: '#7b8c2e',
  development: '#2f9fb3',
  verification: '#e07b39',
  review: '#8a6fdc',
  documentation: '#9a7b52',
  security: '#c4384b',
  deploy: '#3c6e9e',
}

export function departmentColor(id: string | null | undefined): string {
  if (!id) return '#888888'
  const known = KNOWN[id]
  if (known) return known
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return `hsl(${h % 360} 55% 50%)`
}
