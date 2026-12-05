/**
 * 图标注册表：界面图标统一为内联 SVG（24 网格 / 描边 2 / 跟随 currentColor）。
 *
 * 两种用法：
 * - 静态模板（index.html 与 src/templates/*.html）里写 `<button data-icon="close">`，
 *   启动时经 mountIcons 一次性填充——模板保持一行一个按钮，图标路径只在这里维护；
 * - JS 动态创建的节点用 iconSvg('close') 取字符串。
 *
 * 取代此前混用的 emoji（🌙 / ☀️：各平台字形不同、不跟主题色）与文本字形
 * （⋯ × ✕ ⚙：字体回退导致粗细不一，有的面板甚至显示成「关闭」两个字）。
 * 线条风格参照 Lucide（ISC 许可）。
 *
 * @author chiangyang
 */

/** 图标名 → SVG 内部节点 */
const ICONS: Record<string, string> = {
  /** 侧边栏大纲开关（列表树） */
  outline:
    '<path d="M21 12h-8"/><path d="M21 6H8"/><path d="M21 18h-8"/><path d="M3 6v4c0 1.1.9 2 2 2h3"/><path d="M3 10v6c0 1.1.9 2 2 2h3"/>',
  /** 文件栏（文件夹） */
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  /** 视图：所见即所得编辑（铅笔） */
  pencil: '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
  /** 视图：左右分屏（双栏） */
  columns: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M12 3v18"/>',
  /** 视图：源码（尖括号） */
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  /** 主题：浅色下显示（点击切深色） */
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  /** 主题：深色下显示（点击切浅色） */
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  /** ⋯ 更多（三个实心圆点） */
  more: '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  /** 关闭 */
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  /** 上一个 / 下一个 */
  'chevron-up': '<path d="m18 15-6-6-6 6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  /** 图谱设置（滑杆） */
  sliders:
    '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
}

/** 图标名（以注册表的键为准，新增图标自动纳入类型） */
export type IconName = keyof typeof ICONS

/**
 * 生成图标 SVG 字符串。
 * @param name - 图标名（见 ICONS）
 * @param size - 显示尺寸（px，正方形）；具体样式表仍可用 CSS 覆盖
 * @returns SVG 标记；未注册的图标名返回空串（不抛错，缺图标不应拖垮界面）
 */
export function iconSvg(name: IconName, size = 16): string {
  // hasOwn 而非直接取值：name 可能来自 DOM 属性，'constructor' 之类会命中原型链
  if (!Object.hasOwn(ICONS, name)) return ''
  return (
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" ` +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ' +
    `aria-hidden="true">${ICONS[name]}</svg>`
  )
}

/**
 * 把 root 下所有 data-icon 占位元素填上对应图标（幂等：重复填充结果相同）。
 * 须在静态模板注入之后、applyDomTexts 之前调用。
 */
export function mountIcons(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => {
    const svg = iconSvg(el.dataset.icon as IconName)
    if (svg) el.innerHTML = svg
  })
}
