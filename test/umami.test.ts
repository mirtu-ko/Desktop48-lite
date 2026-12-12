import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// 接入口径的守卫：脚本注入、CSP 放行、主机名三处独立生效，任何一处漏掉都会让上报静默失效
// （脚本被 CSP 拦掉 / hostname 留空导致看板分不出来源），运行时又不会报错，只能从源码文本守。

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')
}

const INDEX_HTML = readSource('../index.html')
const TAURI_CONF = readSource('../src-tauri/tauri.conf.json')
const UMAMI = readSource('../src/renderer/src/utils/umami.ts')
const BOOTSTRAP = readSource('../src/bootstrap.ts')
const BOOTSTRAP_FLOAT = readSource('../src/bootstrap-float.ts')

const HOST = 'https://log.v2ing.com'

describe('统计脚本注入', () => {
  it('index.html 引了 umami 脚本，且与 CSP 放行的是同一个源', () => {
    expect(INDEX_HTML).toContain(`src="${HOST}/script.js"`)
    expect(INDEX_HTML).toContain('data-website-id="fb9582f4-983a-46ef-87a8-8e7393766bb5"')
    expect(TAURI_CONF).toContain(`script-src 'self' ${HOST}`)
  })

  it('关掉自动采集：页面是 file://，自动 pageview 会带上本机安装路径', () => {
    expect(INDEX_HTML).toContain('data-auto-track="false"')
  })

  it('脚本必须 async：否则域名超时会卡住 main.ts', () => {
    expect(INDEX_HTML).toMatch(/<script\s+async\s+src="https:\/\/log\.v2ing\.com\/script\.js"/)
  })
})

describe('上报主机名', () => {
  it('固定为 Desktop48.lite，不复用原版的 Desktop48.app', () => {
    expect(UMAMI).toContain('const REPORT_HOSTNAME = \'Desktop48.lite\'')
    expect(UMAMI).not.toContain('Desktop48.app')
  })

  it('send() 把主机名写进每一条上报', () => {
    expect(UMAMI).toContain('hostname: REPORT_HOSTNAME')
  })
})

describe('页面访问与启动事件', () => {
  it('主窗 afterEach 上报 pageview（首次导航同样触发）', () => {
    expect(BOOTSTRAP).toContain('router.afterEach((to, from) => trackPage(to.fullPath, from.fullPath))')
  })

  it('独立播放窗自己上报，因为它不装 router', () => {
    expect(BOOTSTRAP_FLOAT).toContain('trackPage(FLOAT_WINDOW_HASH_PATH)')
  })

  it('app:start 带应用版本（UA 只能解析出 OS）', () => {
    expect(BOOTSTRAP).toMatch(/trackEvent\('app:start', \{ version \}\)/)
  })
})
