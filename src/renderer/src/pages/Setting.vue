<script setup lang="ts">
/**
 * lite 差异（跟版合并时必读）：
 * - 无自动更新：useUpdater、?focus=update 聚焦逻辑已移除。
 * - 分组内容都在 components/setting/*，本文件只做导航与跨组共享状态。
 */
import { useAppConfig } from '@renderer/composables/use-app-config'
import { usePocketFollowSync } from '@renderer/composables/use-pocket-follow'
import { ensureDanmakuDisplay } from '@renderer/stores/danmaku-display'
import { ensureFloatTopmost } from '@renderer/stores/float-topmost'
import { useBlockedMembersStore } from '@renderer/stores/member-flags'
import { refreshPocketAccounts, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { ensureRoomMessageDisplay } from '@renderer/stores/room-message-display'
import { countBucket, trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { defineAsyncComponent, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import SettingAbout from '../components/setting/SettingAbout.vue'
import SettingAccount from '../components/setting/SettingAccount.vue'
import SettingApp from '../components/setting/SettingApp.vue'
import SettingContent from '../components/setting/SettingContent.vue'
import SettingMedia from '../components/setting/SettingMedia.vue'
import { usePocketAccount } from '../composables/use-pocket-account'
import { usePocketCheckIn } from '../composables/use-pocket-checkin'

/**
 * 设置页外壳：左侧分组导航 + 滚动联动，内容按分组拆成组件。
 *
 * 拆分口径（组件 → 数据来源）：
 * - SettingAccount  账号：use-pocket-account（登录态 / 登录 / 验证）
 * - SettingMedia    播放与文件：use-app-config、stores/float-topmost
 * - SettingContent  内容与可见性：stores/member-flags
 * - SettingApp      应用：版本、网络诊断
 * - SettingDev      开发：仅开发模式挂载的调试能力统一入口
 * - SettingAbout    关于：data/setting-links 的静态清单
 *
 * 页面只持有「跨分组共享」的东西：分组标题（导航滚动锚点必须由页面自己渲染）、
 * 签到与关注同步（跨账号卡与验证弹窗两个入口），以及挂载时的一次性初始化。
 * 分组标题保留 `data-setting-group`，所以滚动联动逻辑与拆分组件的数量无关。
 */

const router = useRouter()

// ===== 跨分组共享的状态 =====

/** 下载目录（SettingMedia 使用） */
const appConfig = useAppConfig()
/** 屏蔽名单（SettingContent 使用） */
const { blockedMembers, refreshBlockedMembers, unblockMember, clearBlockedMembers } = useBlockedMembersStore()
/** 口袋关注同步：启动时静默拉取一次，验证弹窗里也能手动拉 */
const {
  syncing: followSyncing,
  syncPulled: followSyncPulled,
  syncError: followSyncError,
  sync: syncPocketFollow,
  syncIfStale: syncPocketFollowIfStale,
} = usePocketFollowSync()

/** 账号卡与登录弹窗（SettingAccount 使用）；登录成功后顺带同步口袋关注 */
const account = usePocketAccount(() => {
  void syncPocketFollow()
})
/** 签到（SettingAccount 的签到按钮使用） */
const checkIn = usePocketCheckIn()

/**
 * 手动拉取口袋关注：结果用消息提示。失败原因来自 syncError（如未登录 / 网络错误），
 * 与启动时的静默拉取不同——用户主动点了按钮，就应得到明确反馈。
 */
async function handleSyncFollow() {
  const ok = await syncPocketFollow()
  if (ok) {
    ElMessage({ message: `口袋关注已拉取（${followSyncPulled.value} 人）`, type: 'success' })
    return
  }
  ElMessage.error(followSyncError.value || '拉取关注失败，请稍后重试')
}

/** 签到按钮：防连点、奖励文案与错误转写都在 use-pocket-checkin 里，这里只负责弹提示 */
async function handleCheckIn() {
  const { ok, message } = await checkIn.checkIn()
  if (!message)
    return
  if (ok)
    ElMessage.success(message)
  else
    ElMessage.warning(message)
}

/** 屏蔽成员入口在成员页 */
function goMembers() {
  router.push('/members')
}

/**
 * 设置页的两个屏蔽名单出口（解除单个 / 清空）。
 *
 * 与卡片、详情抽屉共用 `member:block` 口径，`from: 'setting'` 标记入口：
 * 设置页是用户主动清理名单的唯一地方，「屏蔽了又清掉」的比例正是判断该功能是否有害的关键，
 * 而这条路径此前完全无数据。count 只报分桶（清空的绝对条数不是产品问题）。失败分支也要记，
 * 否则「点了没反应」会被当成「没人点」。
 */
async function handleUnblock(userId: number) {
  const ok = await unblockMember(userId)
  trackEvent('member:block', { action: 'unblock', from: 'setting', ...(ok ? {} : { result: 'fail' }) })
}

async function handleClearBlocked() {
  const count = blockedMembers.value.length
  await clearBlockedMembers()
  // clear() 不返回成败：以本地名单是否真的清空判定（成功即空，失败保持原样）
  const cleared = count > 0 && blockedMembers.value.length === 0
  trackEvent('member:block', {
    action: 'unblock_all',
    from: 'setting',
    count: countBucket(count),
    ...(cleared ? {} : { result: 'fail' }),
  })
}

const settingScrollRef = ref<any>(null)
const settingRootRef = ref<HTMLElement | null>(null)

onMounted(async () => {
  await appConfig.loadAppConfig()
  await ensureFloatTopmost()
  await ensureDanmakuDisplay()
  await ensureRoomMessageDisplay()
  await refreshBlockedMembers()
  await refreshPocketAuthState()
  // 游客态（activeId=null）下重启后登录态为空，但已保存账号仍在磁盘；必须补拉列表，
  // 否则账号卡不会出现「切换已有账号」入口，用户无法切回。
  await refreshPocketAccounts()
  // 已登录则静默拉取一次口袋关注（friends/id 一次性返回，无分页成本）
  syncPocketFollowIfStale(5 * 60 * 1000)
})

// ===== 左侧分组导航 =====

/**
 * 分组定义：id 对应内容区各组件的 `[data-setting-group]`，
 * label 需与组标题文案保持一致（标题由各组件渲染，这里只做导航）。
 */
const isDev = import.meta.env.DEV
/** 仅开发模式加载开发分组：生产构建静态分支被剔除，SettingDev 不进入产物 */
const SettingDev = isDev
  ? defineAsyncComponent(() => import('../components/setting/SettingDev.vue'))
  : null
const settingGroups = [
  { id: 'account', label: '账号' },
  { id: 'media', label: '播放与文件' },
  { id: 'content', label: '内容与可见性' },
  { id: 'app', label: '应用' },
  ...(isDev ? [{ id: 'dev', label: '开发' }] : []),
  { id: 'about', label: '关于' },
]

const activeGroup = ref(settingGroups[0].id)

/** 平滑滚动期间锁住高亮，避免途经分组被依次点亮；用户中途打断由超时兜底解锁 */
let navTargetId: string | null = null
let navTargetTop = 0
let navLockUntil = 0

function groupElements(): HTMLElement[] {
  return Array.from(settingRootRef.value?.querySelectorAll<HTMLElement>('[data-setting-group]') ?? [])
}

/** 组标题相对滚动视口顶部的位置；不用 offsetTop，避免 offsetParent 差异 */
function groupTop(el: HTMLElement, wrap: HTMLElement): number {
  return el.getBoundingClientRect().top - wrap.getBoundingClientRect().top
}

function syncActiveGroup(wrap: HTMLElement) {
  if (navTargetId) {
    const arrived = Math.abs(wrap.scrollTop - navTargetTop) < 4
    if (arrived || Date.now() > navLockUntil)
      navTargetId = null
    else
      return
  }

  const items = groupElements()
  if (!items.length)
    return

  let current = items[0].dataset.settingGroup ?? settingGroups[0].id
  for (const el of items) {
    if (groupTop(el, wrap) > 40)
      break
    current = el.dataset.settingGroup ?? current
  }

  // 末尾分组内容较矮时永远到不了判定线，滚到底即视为最后一组；
  // 内容不足一屏时不做此判定，否则首屏就会被误标成「关于」
  const scrollable = wrap.scrollHeight - wrap.clientHeight > 40
  if (scrollable && wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 4)
    current = items[items.length - 1].dataset.settingGroup ?? current

  activeGroup.value = current
}

function onSettingScroll() {
  const wrap = settingScrollRef.value?.wrapRef as HTMLElement | undefined
  if (wrap)
    syncActiveGroup(wrap)
}

/** 滚到指定元素并同步左侧导航高亮；平滑滚动期间用 navTargetId 锁住途经分组 */
function scrollToElement(target: HTMLElement, group: string) {
  const wrap = settingScrollRef.value?.wrapRef as HTMLElement | undefined
  if (!wrap)
    return

  navTargetTop = Math.max(0, wrap.scrollTop + groupTop(target, wrap) - 12)
  navTargetId = group
  navLockUntil = Date.now() + 1200
  activeGroup.value = group
  wrap.scrollTo({ top: navTargetTop, behavior: 'smooth' })
}

function scrollToGroup(id: string) {
  const target = settingRootRef.value?.querySelector<HTMLElement>(`[data-setting-group="${id}"]`)
  if (target)
    scrollToElement(target, id)
}

</script>

<template>
  <el-scrollbar
    ref="settingScrollRef"
    class="scrollbar-wrapper"
    wrap-class="scrollbar-wrapper"
    @scroll="onSettingScroll"
  >
    <div
      ref="settingRootRef"
      class="setting-root"
    >
      <nav class="setting-nav" aria-label="设置分组导航">
        <span class="setting-nav-title">设置</span>
        <button
          v-for="group in settingGroups"
          :key="group.id"
          type="button"
          class="setting-nav-item"
          :class="{ 'is-active': activeGroup === group.id }"
          :aria-current="activeGroup === group.id ? 'location' : undefined"
          @click="scrollToGroup(group.id)"
        >
          {{ group.label }}
        </button>
      </nav>
      <div class="setting-content">
        <SettingAccount
          :account="account"
          :checking-in="checkIn.checkingIn.value"
          :follow-syncing="followSyncing"
          @check-in="handleCheckIn"
          @sync-follow="handleSyncFollow"
        />
        <SettingMedia :app-config="appConfig" />
        <SettingContent
          :blocked-members="blockedMembers"
          @unblock="handleUnblock"
          @clear-all="handleClearBlocked"
          @go-members="goMembers"
        />
        <SettingApp />
        <component :is="SettingDev" v-if="SettingDev" />
        <SettingAbout />
      </div>
    </div>
  </el-scrollbar>
</template>

<style lang="scss">
/* 非 scoped：分组组件里的 .setting-row / .row-* 必须能被全局命中。
   规则本身包在 .setting-root 下，只对设置页生效。 */
@use '../components/setting/setting-shared';
</style>

<style scoped lang="scss">
@use '../assets/css/fluid' as *;

/* 页面外壳：导航 + 内容容器；分组卡片的样式分别在各分组组件里 */
.setting-root {
  /* 左 152px 导航 + 24px 间距 + 右侧内容，内容区仍以约 880px 为上限 */
  max-width: 1120px;
  margin: 0 auto;
  /* 底部留出悬浮 Dock 的高度（--dock-reserve），避免最后一张卡片被遮挡 */
  padding: fluid(14px, 20px) 24px var(--dock-reserve);
  display: flex;
  align-items: flex-start;
  gap: fluid(18px, 24px);
}

.setting-content {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: fluid(10px, 14px);
  min-width: 0;
}

/* 左侧分组导航：粘性停靠在滚动容器顶部；激活态竖条与内容区组标签同语言 */
.setting-nav {
  position: sticky;
  top: fluid(14px, 20px);
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 152px;
  padding: 10px;
  border: 1px solid rgba(255, 255, 255, 0.85);
  border-radius: var(--radius-lg);
  background: rgba(255, 255, 255, 0.82);
  backdrop-filter: blur(16px) saturate(165%);
  box-shadow: var(--shadow-sm);
}

.setting-nav-title {
  padding: 2px 10px 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--el-text-color-secondary);
}

.setting-nav-item {
  position: relative;
  width: 100%;
  padding: fluid(8px, 9px) 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--el-text-color-regular);
  font-family: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition:
    color 0.16s ease,
    background 0.16s ease;

  &:hover {
    color: var(--brand-ink);
    background: var(--brand-soft);
  }

  &.is-active {
    color: var(--brand-ink);
    font-weight: 600;
    background: var(--brand-soft);

    &::before {
      content: '';
      position: absolute;
      top: 9px;
      bottom: 9px;
      left: 2px;
      width: 3px;
      border-radius: var(--radius-pill);
      background: var(--gradient-brand);
    }
  }
}

/* 窄窗收回单列，避免导航把卡片挤得过窄 */
@media (max-width: 1000px) {
  .setting-root {
    max-width: 880px;
  }

  .setting-nav {
    display: none;
  }
}
</style>
