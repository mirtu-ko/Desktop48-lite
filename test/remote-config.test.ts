import { describe, expect, it } from 'vitest'
import {
  defaultRemoteConfig,
  isRemoteConfigExpired,
  parseRemoteConfig,
  parseRemoteConfigCache,
  REMOTE_CONFIG_MAX_STALE_MS,
  resolveMediaConfig,
} from '../src/common/remote-config'

describe('远程配置解析', () => {
  it('空配置/缺省字段按全部展示处理', () => {
    const config = parseRemoteConfig({ version: 1, entries: {} })
    expect(config).not.toBeNull()
    expect(config?.entries.media).toEqual({
      visible: true,
      reason: '',
      tabs: { albums: true, videos: true, site: true },
    })
    expect(resolveMediaConfig({ config: config!, fetchedAt: Date.now() })).toEqual(config!.entries.media)
  })

  it('完整解析 visible / reason / tabs 并过滤未知字段', () => {
    const config = parseRemoteConfig({
      version: 1,
      expiresAt: 1_800_000_000_000,
      futureField: true,
      entries: {
        media: {
          visible: false,
          reason: '  临时维护  ',
          unknown: 1,
          tabs: { albums: true, videos: false, other: false },
        },
        unknownEntry: { visible: false },
      },
    })
    expect(config).toEqual({
      version: 1,
      expiresAt: 1_800_000_000_000,
      entries: {
        media: {
          visible: false,
          reason: '临时维护',
          tabs: { albums: true, videos: false, site: true },
        },
      },
    })
  })

  it('版本不认识 / 字段类型非法 / 过期时间非法一律返回 null（fail-open）', () => {
    expect(parseRemoteConfig(null)).toBeNull()
    expect(parseRemoteConfig([])).toBeNull()
    expect(parseRemoteConfig({ version: 2, entries: {} })).toBeNull()
    expect(parseRemoteConfig({ version: 1, entries: { media: { visible: 'false' } } })).toBeNull()
    expect(parseRemoteConfig({ version: 1, entries: { media: { tabs: { albums: 1 } } } })).toBeNull()
    expect(parseRemoteConfig({ version: 1, expiresAt: 'not-date', entries: {} })).toBeNull()
    expect(parseRemoteConfig({ version: 1, entries: 'oops' })).toBeNull()
  })

  it('expiresAt 支持 ISO 字符串；reason 截断到 120 字', () => {
    const config = parseRemoteConfig({
      version: 1,
      expiresAt: '2026-12-31T00:00:00.000Z',
      entries: { media: { reason: 'a'.repeat(200) } },
    })
    expect(config?.expiresAt).toBe(Date.parse('2026-12-31T00:00:00.000Z'))
    expect(config?.entries.media.reason.length).toBe(120)
  })

  it('到期或缓存超过最大信任时长后回退默认展示', () => {
    const now = 1_800_000_000_000
    const config = parseRemoteConfig({ version: 1, expiresAt: now + 1000, entries: { media: { visible: false } } })!
    expect(resolveMediaConfig({ config, fetchedAt: now }, now).visible).toBe(false)
    expect(isRemoteConfigExpired(config, now, now + 1000)).toBe(true)
    expect(resolveMediaConfig({ config, fetchedAt: now }, now + 1000).visible).toBe(true)

    const noExpiry = parseRemoteConfig({ version: 1, entries: { media: { visible: false } } })!
    expect(isRemoteConfigExpired(noExpiry, now, now + REMOTE_CONFIG_MAX_STALE_MS - 1)).toBe(false)
    expect(isRemoteConfigExpired(noExpiry, now, now + REMOTE_CONFIG_MAX_STALE_MS)).toBe(true)
    expect(resolveMediaConfig({ config: noExpiry, fetchedAt: now }, now + REMOTE_CONFIG_MAX_STALE_MS).tabs).toEqual({
      albums: true,
      videos: true,
      site: true,
    })
    expect(resolveMediaConfig(null)).toEqual(defaultRemoteConfig().entries.media)
  })

  it('落盘缓存校验 fetchedAt 与 config', () => {
    const config = parseRemoteConfig({ version: 1, entries: {} })!
    expect(parseRemoteConfigCache({ fetchedAt: 100, config })).toEqual({ fetchedAt: 100, config })
    expect(parseRemoteConfigCache({ fetchedAt: 0, config })).toBeNull()
    expect(parseRemoteConfigCache({ fetchedAt: 100, config: { version: 2 } })).toBeNull()
    expect(parseRemoteConfigCache('oops')).toBeNull()
  })
})
