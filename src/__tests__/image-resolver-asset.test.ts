/**
 * 图片显示地址的 asset 协议解析（Tauri 壳）。
 *
 * Windows WebView2 不允许 http(s) 页面加载 file:// 资源，相对路径图片必须经
 * `convertFileSrc` 转成 asset URL；asset 协议拒绝含 `..` 的路径，故解析前要
 * 先折叠目录段。`allowImageDir` 负责把文档目录加入协议白名单，且幂等、失败可重试。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Schema } from '@milkdown/kit/prose/model'
import { EditorState } from '@milkdown/kit/prose/state'
import type { Decoration } from '@milkdown/kit/prose/view'

/** 放行成功的目录（按调用顺序）；failNext 控制下一次调用失败以验证重试 */
const allowCalls: string[] = []
let failNext = false

vi.stubGlobal('window', {
  tmdAPI: {
    isNative: true,
    // 与 Tauri convertFileSrc 的 Windows 形态一致：整条路径百分号编码
    imageSrc: (p: string) => `asset://localhost/${encodeURIComponent(p)}`,
    allowAssetDir: async (dir: string) => {
      if (failNext) {
        failNext = false
        throw new Error('denied')
      }
      allowCalls.push(dir)
    },
  },
})

// 静态 import 会先于 stubGlobal 执行（native 在模块加载时捕获 window.tmdAPI），
// 故动态导入被测模块，让桩先生效
const { createImageResolverPlugin, imageBaseDirKey, setImageBaseDir, allowImageDir } =
  await import('../image-resolver')
const plugin = createImageResolverPlugin()

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    text: { group: 'inline' },
    image: { group: 'inline', inline: true, atom: true, attrs: { src: { default: '' } } },
  },
})
const docOf = (src: string) =>
  schema.node('doc', null, [schema.node('paragraph', null, [schema.nodes.image.create({ src })])])
const decos = (state: EditorState): Decoration[] => imageBaseDirKey.getState(state)?.find() ?? []
const deco = (state: EditorState) =>
  (decos(state)[0] as unknown as { type: { attrs: { src?: string } } })?.type.attrs?.src

beforeEach(() => {
  setImageBaseDir(null)
  allowCalls.length = 0
  failNext = false
})

describe('asset 协议图片地址', () => {
  it('相对路径转 asset URL，且进入协议前折叠 ..', () => {
    setImageBaseDir('E:\\develop\\docs')
    const state = EditorState.create({
      doc: docOf('images/../assets/my #1.png'),
      plugins: [plugin],
    })
    const src = deco(state) ?? ''
    expect(src.startsWith('asset://localhost/')).toBe(true)
    expect(decodeURIComponent(src.slice('asset://localhost/'.length))).toBe(
      'E:/develop/docs/assets/my #1.png',
    )
  })

  it('POSIX 目录同样转换', () => {
    setImageBaseDir('/home/u/docs')
    const state = EditorState.create({ doc: docOf('a/b.png'), plugins: [plugin] })
    expect(decodeURIComponent((deco(state) ?? '').slice('asset://localhost/'.length))).toBe(
      '/home/u/docs/a/b.png',
    )
  })
})

describe('allowImageDir 目录放行', () => {
  it('同一目录只放行一次；空目录跳过', async () => {
    await allowImageDir('E:/docs-a')
    await allowImageDir('E:/docs-a')
    await allowImageDir(null)
    expect(allowCalls).toEqual(['E:/docs-a'])
  })

  it('放行失败不缓存，后续重试可成功', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    failNext = true
    await allowImageDir('E:/docs-b')
    expect(allowCalls).toEqual([])
    await allowImageDir('E:/docs-b')
    expect(allowCalls).toEqual(['E:/docs-b'])
    errorSpy.mockRestore()
  })
})
