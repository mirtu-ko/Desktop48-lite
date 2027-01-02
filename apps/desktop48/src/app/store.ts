/**
 * 应用级状态与后端调用入口。
 *
 * 页面只拿 `AppStore`：共享状态（snapshot / account / 准备过的直播地址 / 房间草稿）
 * 都在这里，唯一写入口是这里的命令；页面不直接接触 `Desktop48Backend` 或共享 signal。
 */
import { Notifications, Storage, appInfo, signal } from "nsh";
import type {
  DownloadedImage,
  Account,
  AccountEntry,
  AlbumCatalog,
  BilibiliCookieStatus,
  BilibiliCookieValidation,
  BilibiliDanmakuBatch,
  BilibiliFollowedRoom,
  BilibiliLoginPoll,
  BilibiliLoginQr,
  BilibiliRoomInfo,
  CheckInResult,
  CreateBilibiliLiveStreamResult,
  DevChatroomSession,
  DevCopyTokenResult,
  DevDanmakuCaptureState,
  DevInjectRawResult,
  DiagnoseItem,
  LinkedAccountList,
  VerifyResult,
  Desktop48Backend,
  FollowSyncResult,
  GiftPendingReview,
  GiftQuantities,
  GiftSendResult,
  LiveChatroomBatch,
  LiveGiftCatalog,
  LiveGiftOrder,
  RoomGiftCatalog,
  RoomGiftOrder,
  LiveChatroomSendResult,
  LiveDetail,
  LiveFeed,
  LivePlayback,
  LivePlaybackBundle,
  LiveReplay,
  LiveReplayBundle,
  LiveResult,
  MediaTask,
  OfficialSiteVideoGroupDataDto,
  OfficialVideoDetailDto,
  OfficialVideoPageDto,
  PocketBubbleSkinDto,
  PocketFanpaiCost,
  PocketFanpaiQuestionInput,
  PocketFanpaiResult,
  PocketGiftEffectAssetDto,
  PocketMessagePage,
  PocketRoomBubbleSkinDto,
  Recording,
  RemoteConfigSnapshotDto,
  RoomAlbumDownloadProgress,
  RoomAlbumDownloadResult,
  RoomAlbumDownloadSource,
  RoomAlertClickRoute,
  RoomAlertMember,
  RoomAlertNotice,
  RoomAlertPrefs,
  RoomAlertTickResult,
  RoomAnswerResult,
  RoomChannelRef,
  RoomChannelStateDto,
  RoomGate,
  RoomMapEntry,
  RoomMessages,
  RoomOverview,
  RoomPermission,
  RoomQuestion,
  RoomRealtimeBatch,
  RoomRealtimeStatus,
  RoomReplyTarget,
  RoomSendResult,
  RoomServerDetail,
  RoomServerIcon,
  RoomSmallChannel,
  SmsResult,
  ShowDetail,
  ShowFeed,
  ShowPage,
  Snapshot,
  SpeakPermission,
  UnreadBatch,
  UnreadReadMark,
} from "desktop48-native";
import type { RoomDraft } from "../features/rooms/rooms-view";
import { normalizePocketFollowIds, pocketFollowStatus, replayPocketFollowChanges } from "../features/account/pocket-follow";
import { toConversationPage } from "../features/messages/messages-view";

export type DanmakuDisplayKey =
  | "danmakuShowBadges"
  | "danmakuShowSkins"
  | "danmakuShowEntryEffects"
  | "danmakuShowGiftEffects";

export interface DanmakuDisplayState {
  danmakuShowBadges: boolean;
  danmakuShowSkins: boolean;
  danmakuShowEntryEffects: boolean;
  danmakuShowGiftEffects: boolean;
}

export const DANMAKU_DISPLAY_OPTIONS: ReadonlyArray<{
  key: DanmakuDisplayKey;
  label: string;
  description: string;
}> = [
  {
    key: "danmakuShowBadges",
    label: "徽章",
    description: "粉丝牌、名牌、榜单标与各类头衔徽章",
  },
  {
    key: "danmakuShowSkins",
    label: "气泡皮肤",
    description: "自定义弹幕气泡底板与配色（关闭后统一用默认气泡）",
  },
  {
    key: "danmakuShowEntryEffects",
    label: "进场特效",
    description: "高阶用户进场时的顶部横幅动效",
  },
  {
    key: "danmakuShowGiftEffects",
    label: "礼物特效",
    description: "高价值礼物的全屏动画特效",
  },
];

export type RoomMessageDisplayKey =
  | "roomMessageShowAvatarFrames"
  | "roomMessageShowBubbleSkins"
  | "roomMessageShowBackground";

export interface RoomMessageDisplayState {
  roomMessageShowAvatarFrames: boolean;
  roomMessageShowBubbleSkins: boolean;
  roomMessageShowBackground: boolean;
}

export const ROOM_MESSAGE_DISPLAY_OPTIONS: ReadonlyArray<{
  key: RoomMessageDisplayKey;
  label: string;
  description: string;
}> = [
  {
    key: "roomMessageShowAvatarFrames",
    label: "头像框",
    description: "消息发送者佩戴的口袋头像框装饰",
  },
  {
    key: "roomMessageShowBubbleSkins",
    label: "气泡皮肤",
    description: "纯文字消息的定制九宫格气泡与角标",
  },
  {
    key: "roomMessageShowBackground",
    label: "房间背景",
    description: "成员或你为当前房间设置的聊天背景",
  },
];

export type WriteResult = { ok: true } | { ok: false; error: string };

export type ToggleFollowResult =
  | { ok: true; wasBlocked: boolean; wasFollowed: boolean }
  | { ok: false; error: string };

/** 口袋关注（双写）结果：`localSaved` 表示本机名单是否同步成功。 */
export type PocketFollowResult =
  | { ok: true; localSaved: boolean }
  | { ok: false; error: string };

export type ToggleBlockResult =
  | { ok: true; blocked: boolean }
  | { ok: false; error: string };

type MembersSnapshot = Pick<
  Snapshot,
  | "members"
  | "officials"
  | "memberCount"
  | "followedCount"
  | "followedResolved"
  | "followedIds"
  | "blockedCount"
  | "extraAllMembersCount"
>;

function membersPart(snapshot: Snapshot): MembersSnapshot {
  return {
    members: snapshot.members,
    officials: snapshot.officials,
    memberCount: snapshot.memberCount,
    followedCount: snapshot.followedCount,
    followedResolved: snapshot.followedResolved,
    followedIds: snapshot.followedIds,
    blockedCount: snapshot.blockedCount,
    extraAllMembersCount: snapshot.extraAllMembersCount,
  };
}

export function createAppStore(backend: Desktop48Backend) {
  const initialSnapshot = backend.snapshot();
  const snapshotSignal = signal<Snapshot>(initialSnapshot);
  /** 热点页面只订阅成员/设置切片；写设置不再让成员派生逻辑失效，反之亦然。 */
  const membersSignal = signal<MembersSnapshot>(membersPart(initialSnapshot));
  const settingsSignal = signal<Snapshot["settings"]>(initialSnapshot.settings);
  let lastMembersSignature = JSON.stringify(membersSignal());
  let lastSettingsSignature = JSON.stringify(settingsSignal());
  let lastSnapshotSignature = JSON.stringify(initialSnapshot);
  const accountSignal = signal<Account>(backend.accountSnapshot());
  const unreadSignal = signal<UnreadBatch>(backend.unreadSnapshot());
  const remoteConfigSignal = signal<RemoteConfigSnapshotDto>(backend.remoteConfigSnapshot());
  let lastRemoteConfigSignature = JSON.stringify(remoteConfigSignal());
  const mediaTasksSignal = signal<MediaTask[]>([]);
  const unreadMessagesSignal = signal(false);
  let lastMediaTasksSignature = "[]";

  /** 轮询回包与上一份完全一致时不替换数组，避免 NSH 因新引用触发依赖。 */
  function applyMediaTasks(next: MediaTask[]) {
    const signature = JSON.stringify(next);
    if (signature === lastMediaTasksSignature) return;
    lastMediaTasksSignature = signature;
    mediaTasksSignal.set(next);
  }

  /** 把一份完整快照分发到领域切片；内容未变的切片保持原引用，不惊动其订阅者。 */
  function applySnapshot(next: Snapshot): Snapshot {
    const snapshotSignature = JSON.stringify(next);
    if (snapshotSignature !== lastSnapshotSignature) {
      lastSnapshotSignature = snapshotSignature;
      snapshotSignal.set(next);
    }
    const members = membersPart(next);
    const membersSignature = JSON.stringify(members);
    if (membersSignature !== lastMembersSignature) {
      lastMembersSignature = membersSignature;
      membersSignal.set(members);
    }
    const settingsSignature = JSON.stringify(next.settings);
    if (settingsSignature !== lastSettingsSignature) {
      lastSettingsSignature = settingsSignature;
      settingsSignal.set(next.settings);
    }
    return next;
  }

  /** 写操作后唯一的快照刷新点。 */
  function refreshSnapshot() {
    applySnapshot(backend.snapshot());
  }

  /** 未读快照刷新（唯一写入口；轮询与标记已读后都从这里刷新）。 */
  function refreshUnread() {
    unreadSignal.set(backend.unreadSnapshot());
  }

  function refreshRemoteConfig(): RemoteConfigSnapshotDto {
    try {
      const next = backend.remoteConfigSnapshot();
      const signature = JSON.stringify(next);
      if (signature !== lastRemoteConfigSignature) {
        lastRemoteConfigSignature = signature;
        remoteConfigSignal.set(next);
      }
      return next;
    } catch {
      return remoteConfigSignal();
    }
  }

  /** 下载 / 录制任务快照刷新（任务中心与播放器按钮共用）。 */
  function refreshMediaTasks(): MediaTask[] {
    try {
      const next = backend.listMediaTasks();
      applyMediaTasks(next);
      return next;
    } catch {
      return mediaTasksSignal();
    }
  }

  function reload(): Snapshot {
    return applySnapshot(backend.reload());
  }

  function setConfig(key: string, value: string): WriteResult {
    try {
      backend.setConfig(key, value);
      refreshSnapshot();
      return { ok: true };
    } catch (error) {
      refreshSnapshot();
      return { ok: false, error: String(error) };
    }
  }

  function restoreBackup(name: string): WriteResult {
    try {
      applySnapshot(backend.restoreBackup(name));
      return { ok: true };
    } catch (error) {
      refreshSnapshot();
      return { ok: false, error: String(error) };
    }
  }

  function toggleFollow(member: { userId: number; followed: boolean; blocked: boolean }): ToggleFollowResult {
    const wasBlocked = member.blocked;
    const wasFollowed = member.followed;
    // 已屏蔽且已关注时点击只解除屏蔽，关注态不变，不触发双写。
    const followChanged = !wasBlocked || !wasFollowed;
    try {
      // 原版规则：已屏蔽时点击关注先解除屏蔽；原本未关注才继续关注。
      if (wasBlocked) backend.setBlocked(member.userId, false);
      if (followChanged) backend.setFollowed(member.userId, !wasFollowed);
      refreshSnapshot();
      if (followChanged) {
        mirrorPocketFollow(member.userId, !wasFollowed);
        if (!wasFollowed) void runUnreadTick();
      }
      return { ok: true, wasBlocked, wasFollowed };
    } catch (error) {
      refreshSnapshot();
      return { ok: false, error: String(error) };
    }
  }

  /** 只写本机关注名单（房间页「本地关注」开关，不动口袋账号）。 */
  function setLocalFollow(userId: number, followed: boolean): WriteResult {
    try {
      backend.setFollowed(userId, followed);
      refreshSnapshot();
      if (followed) void runUnreadTick();
      return { ok: true };
    } catch (error) {
      refreshSnapshot();
      return { ok: false, error: String(error) };
    }
  }

  /** 账号维度键：换号 / 重新登录 / 退出都会改变它，用于丢弃换号后的旧回包。 */
  function accountKey(): string {
    const current = accountSignal();
    return `${current.loggedIn ? 1 : 0}|${current.userId}|${current.savedAtMs}`;
  }

  /**
   * 页面会话边界使用的账号键：账号列表切换、重新登录和退出都会改变它。
   * 与后端校验用的 accountKey 分开，避免改变跨网络调用已有的身份格式。
   */
  function accountSessionKey(): string {
    const current = accountSignal();
    return `${accountKey()}|${current.accountId}`;
  }

  // ===== 私信未读轻量探测（消息盒没有后台轮询，只供房间/消息切换条展示红点） =====
  let unreadMessagesRevision = 0;
  let unreadMessagesInflight: Promise<void> | undefined;

  function clearMessagesUnread() {
    unreadMessagesRevision++;
    unreadMessagesInflight = undefined;
    if (unreadMessagesSignal()) unreadMessagesSignal.set(false);
  }

  function setMessagesUnread(value: boolean) {
    if (unreadMessagesSignal() !== value) unreadMessagesSignal.set(value);
  }

  function refreshMessagesUnread(): Promise<void> {
    if (!accountSignal().loggedIn) {
      clearMessagesUnread();
      return Promise.resolve();
    }
    if (unreadMessagesInflight) return unreadMessagesInflight;
    const owner = accountKey();
    const revision = unreadMessagesRevision;
    let task: Promise<void>;
    task = backend
      .pocketGetConversations(0)
      .then((page) => {
        if (revision !== unreadMessagesRevision || accountKey() !== owner) return;
        setMessagesUnread(
          toConversationPage(page.items as unknown[]).some((item) => item.unreadCount > 0),
        );
      })
      .catch(() => {
        // 红点仅作轻量提示，拉取失败静默降级
      })
      .finally(() => {
        if (unreadMessagesInflight === task) unreadMessagesInflight = undefined;
      });
    unreadMessagesInflight = task;
    return task;
  }

  /** 口袋账号关注 ID 镜像（房间页来源区分与口袋关注开关状态），不进本地名单。 */
  const pocketFollowedSignal = signal<Set<number>>(new Set<number>());
  const pocketFollowedLoadedSignal = signal(false);
  const pocketFollowSyncedAtSignal = signal<number | null>(null);
  const pocketFollowSyncingSignal = signal(false);
  const pocketFollowPendingSignal = signal<Set<number>>(new Set<number>());
  const pocketFollowErrorSignal = signal("");
  let pocketFollowLoading: Promise<boolean> | null = null;
  // 每个在途读取各自记录期间成功写入的关注变化，回包落地前逐一回放。
  const pocketFollowReads = new Set<Map<number, boolean>>();
  let followSyncPromise: Promise<FollowSyncResult> | null = null;
  let followSyncedAt = 0;

  function updatePocketFollowSyncing() {
    pocketFollowSyncingSignal.set(Boolean(pocketFollowLoading || followSyncPromise));
  }

  function notePocketFollowed(userId: number, followed: boolean) {
    const current = pocketFollowedSignal();
    if (current.has(userId) === followed) return;
    const next = new Set(current);
    if (followed) next.add(userId);
    else next.delete(userId);
    pocketFollowedSignal.set(next);
  }

  /** 写成功后既更新镜像，也记进正在进行的同步读取；旧回包回来时回放这条变更，避免覆盖。 */
  function recordPocketFollowed(userId: number, followed: boolean) {
    notePocketFollowed(userId, followed);
    for (const changes of pocketFollowReads) changes.set(userId, followed);
  }

  function markPocketFollowPending(userId: number, active: boolean) {
    const current = pocketFollowPendingSignal();
    if (current.has(userId) === active) return;
    const next = new Set(current);
    if (active) next.add(userId);
    else next.delete(userId);
    pocketFollowPendingSignal.set(next);
  }

  /** 账号切换（换号 / 重新登录 / 退出）时彻底重置镜像与在途状态，旧回包由身份校验丢弃。 */
  function clearPocketFollowed() {
    if (pocketFollowedSignal().size > 0) pocketFollowedSignal.set(new Set<number>());
    if (pocketFollowPendingSignal().size > 0) pocketFollowPendingSignal.set(new Set<number>());
    pocketFollowedLoadedSignal.set(false);
    pocketFollowSyncedAtSignal.set(null);
    pocketFollowSyncingSignal.set(false);
    pocketFollowErrorSignal.set("");
    pocketFollowReads.clear();
    pocketFollowLoading = null;
    followSyncPromise = null;
    followSyncedAt = 0;
  }

  function pocketFollowStatusFor(userId?: number): ReturnType<typeof pocketFollowStatus> {
    const id = Number(userId);
    return pocketFollowStatus(
      accountSignal().loggedIn,
      Number.isFinite(id) && pocketFollowPendingSignal().has(id),
      pocketFollowSyncingSignal(),
      pocketFollowSyncedAtSignal(),
      pocketFollowErrorSignal(),
    );
  }

  /** 拉取口袋账号关注 ID 更新镜像；与本地名单合并共用一次同步结果，失败保留旧镜像并标记可重试。 */
  function refreshPocketFollowed(): Promise<boolean> {
    const startedKey = accountKey();
    // 本地名单合并同步已返回完整关注 ID 时直接复用，不再重复请求接口。
    if (followSyncPromise) {
      return followSyncPromise.then(
        () => accountKey() === startedKey,
        () => false,
      );
    }
    if (pocketFollowLoading) return pocketFollowLoading;
    if (!accountSignal().loggedIn) {
      clearPocketFollowed();
      return Promise.resolve(false);
    }
    const changes = new Map<number, boolean>();
    pocketFollowReads.add(changes);
    let promise: Promise<boolean>;
    promise = backend
      .pocketFollowedIds(startedKey)
      .then((result) => {
        if (accountKey() !== startedKey || !pocketFollowReads.has(changes)) return false;
        const ids = replayPocketFollowChanges(normalizePocketFollowIds(result.ids), changes);
        pocketFollowedSignal.set(ids);
        pocketFollowedLoadedSignal.set(true);
        pocketFollowSyncedAtSignal.set(Date.now());
        pocketFollowErrorSignal.set("");
        return true;
      })
      .catch((error) => {
        if (accountKey() === startedKey && pocketFollowReads.has(changes)) {
          pocketFollowErrorSignal.set(String(error ?? ""));
          // 同步失败也结束等待，房间页降级显示缓存/本地来源，不能一直隐藏标签。
          pocketFollowedLoadedSignal.set(true);
        }
        return false;
      })
      .finally(() => {
        pocketFollowReads.delete(changes);
        if (pocketFollowLoading === promise) {
          pocketFollowLoading = null;
          updatePocketFollowSyncing();
        }
      });
    pocketFollowLoading = promise;
    updatePocketFollowSyncing();
    return promise;
  }

  type PocketFollowWriteResult = { ok: true } | { ok: false; error: string };

  /** 账号侧关注/取关的唯一写入口：同一成员 pending 期间不重复发请求，成功后记录给同步读取回放。 */
  async function writePocketFollow(userId: number, followed: boolean): Promise<PocketFollowWriteResult> {
    if (!accountSignal().loggedIn) return { ok: false, error: "请先登录 Pocket 账号" };
    const startedKey = accountKey();
    if (pocketFollowPendingSignal().has(userId)) {
      return { ok: false, error: "关注状态同步中，请稍候重试" };
    }
    markPocketFollowPending(userId, true);
    try {
      await backend.setPocketFollowed(userId, followed, startedKey);
    } catch (error) {
      return { ok: false, error: String(error) };
    } finally {
      // 换号/退出已清空 pending；只有同账号才需要移除本次 pending。
      if (accountKey() === startedKey) markPocketFollowPending(userId, false);
    }
    if (accountKey() !== startedKey) return { ok: false, error: "口袋账号已切换，请重试" };
    recordPocketFollowed(userId, followed);
    return { ok: true };
  }

  /** 本机 toggle 的关注双写：成功才更新镜像，失败静默（本地关注照常生效）。 */
  function mirrorPocketFollow(userId: number, followed: boolean) {
    if (!accountSignal().loggedIn) return;
    void writePocketFollow(userId, followed).catch(() => {
      // 双写失败不打扰成员页；可在设置页重新拉取关注对齐。
    });
  }

  /** 在口袋账号关注一位成员，并同步并入本机关注名单（双写）。 */
  async function followPocket(userId: number): Promise<PocketFollowResult> {
    const result = await writePocketFollow(userId, true);
    if (!result.ok) return result;
    let localSaved = true;
    try {
      backend.setFollowed(userId, true);
    } catch {
      localSaved = false;
    }
    refreshSnapshot();
    void runUnreadTick();
    return { ok: true, localSaved };
  }

  /** 在口袋账号取消关注一位成员：只写账号与镜像，本机关注保留。 */
  async function unfollowPocket(userId: number): Promise<WriteResult> {
    const result = await writePocketFollow(userId, false);
    return result.ok ? { ok: true } : result;
  }

  function toggleBlock(member: { userId: number; followed: boolean; blocked: boolean }): ToggleBlockResult {
    try {
      const blocked = !member.blocked;
      backend.setBlocked(member.userId, blocked);
      refreshSnapshot();
      return { ok: true, blocked };
    } catch (error) {
      refreshSnapshot();
      return { ok: false, error: String(error) };
    }
  }

  /** 直接写屏蔽位（设置页解除单个 / 清空名单用，不动关注态）。 */
  function setBlocked(userId: number, blocked: boolean): WriteResult {
    try {
      backend.setBlocked(userId, blocked);
      refreshSnapshot();
      return { ok: true };
    } catch (error) {
      refreshSnapshot();
      return { ok: false, error: String(error) };
    }
  }

  let unreadTicking = false;

  /** 本进程内已验证通过暗号的小房间频道（按 channelId 及可选 questionId 绑定）；不落盘，换账号 / 退出时清空。 */
  const unlockedSmallChannels = new Map<string, string>();
  const unlockVersion = signal(0);
  function clearSmallRoomUnlocks() {
    if (unlockedSmallChannels.size === 0) return;
    unlockedSmallChannels.clear();
    unlockVersion.set(unlockVersion() + 1);
  }
  function isSmallRoomUnlocked(channelId: string, questionId?: string): boolean {
    unlockVersion();
    if (!channelId || !unlockedSmallChannels.has(channelId)) return false;
    const savedQuestion = unlockedSmallChannels.get(channelId) ?? "";
    if (questionId && savedQuestion && savedQuestion !== questionId) return false;
    return true;
  }
  function markSmallRoomUnlocked(channelId: string, questionId = "") {
    if (!channelId) return;
    if (unlockedSmallChannels.get(channelId) === questionId && unlockedSmallChannels.has(channelId)) return;
    unlockedSmallChannels.set(channelId, questionId);
    unlockVersion.set(unlockVersion() + 1);
  }
  function forgetSmallRoomUnlock(channelId: string) {
    if (!channelId || !unlockedSmallChannels.has(channelId)) return;
    unlockedSmallChannels.delete(channelId);
    unlockVersion.set(unlockVersion() + 1);
  }

  /** 执行一轮未读检测；并发调用直接忽略，失败返回 false。 */
  async function runUnreadTick(): Promise<boolean> {
    if (unreadTicking) return false;
    if (!accountSignal().loggedIn) return false;
    unreadTicking = true;
    try {
      const changed = await backend.unreadTick();
      refreshUnread();
      return changed;
    } catch {
      refreshUnread();
      return false;
    } finally {
      unreadTicking = false;
    }
  }

  /** 标记某成员主房间已读；返回清零前的旧水位（无则 null）。 */
  async function markRoomRead(userId: number, target: "room" | "small" = "room"): Promise<UnreadReadMark | null> {
    try {
      const mark = await backend.markRoomRead(userId, target);
      refreshUnread();
      return mark.found ? mark : null;
    } catch {
      refreshUnread();
      return null;
    }
  }

  /** 同一次同步回包里的关注 ID 同时更新口袋镜像；同步期间发生的写操作会回放到新集合。 */
  function applyFollowSyncResult(result: FollowSyncResult, changes: ReadonlyMap<number, boolean>) {
    const base = normalizePocketFollowIds(result.ids ?? []);
    const ids = replayPocketFollowChanges(base, changes);
    pocketFollowedSignal.set(ids);
    pocketFollowedLoadedSignal.set(true);
    pocketFollowSyncedAtSignal.set(Date.now());
    pocketFollowErrorSignal.set("");
  }

  /** 从口袋拉取关注并合并进本地名单；并发调用共用同一次请求，同包更新口袋镜像避免二次请求。 */
  function syncFollows(): Promise<FollowSyncResult> {
    if (followSyncPromise) return followSyncPromise;
    const startedKey = accountKey();
    const changes = new Map<number, boolean>();
    pocketFollowReads.add(changes);
    let promise: Promise<FollowSyncResult>;
    promise = (async () => {
      try {
        const result = await backend.syncPocketFollowed(startedKey);
        if (accountKey() === startedKey && pocketFollowReads.has(changes)) {
          applyFollowSyncResult(result, changes);
          followSyncedAt = Date.now();
          refreshSnapshot();
          // 新合并的关注成员也要尽快进入未读检测。
          void runUnreadTick();
        }
        return result;
      } catch (error) {
        if (accountKey() === startedKey && pocketFollowReads.has(changes)) {
          pocketFollowErrorSignal.set(String(error ?? ""));
          pocketFollowedLoadedSignal.set(true);
        }
        throw error;
      }
    })().finally(() => {
      pocketFollowReads.delete(changes);
      if (followSyncPromise === promise) {
        followSyncPromise = null;
        updatePocketFollowSyncing();
      }
    });
    followSyncPromise = promise;
    updatePocketFollowSyncing();
    return promise;
  }

  /** 启动时静默同步：未登录跳过，距上次成功不足 intervalMs 也跳过，失败静默。 */
  function syncFollowsIfStale(intervalMs: number): Promise<FollowSyncResult | null> {
    if (!accountSignal().loggedIn) return Promise.resolve(null);
    if (followSyncedAt > 0 && Date.now() - followSyncedAt < intervalMs) return Promise.resolve(null);
    return syncFollows().catch(() => null);
  }

  /** 左列房间置顶名单（本地展示偏好），与原版一样存 key-value 存储而非 database.json。 */
  const ROOM_PINS_STORAGE_KEY = "desktop48.roomPins";
  const pinnedRoomIds = signal<number[]>([]);
  let roomPinsLoading: Promise<void> | null = null;
  function loadRoomPins(): Promise<void> {
    if (!roomPinsLoading) {
      roomPinsLoading = (async () => {
        try {
          const raw = await Storage.getItem(ROOM_PINS_STORAGE_KEY);
          if (!raw) return;
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) return;
          const ids = parsed
            .map((value) => Number(value))
            .filter((value) => Number.isFinite(value) && value > 0);
          pinnedRoomIds.set(Array.from(new Set(ids)));
        } catch {
          // 读不到（存储拒绝 / 存量脏了）按空名单起步，不影响列表本身。
        }
      })();
    }
    return roomPinsLoading;
  }
  function isRoomPinned(userId: number): boolean {
    return pinnedRoomIds().includes(userId);
  }
  async function toggleRoomPin(userId: number): Promise<boolean> {
    const current = pinnedRoomIds();
    const next = current.includes(userId)
      ? current.filter((id) => id !== userId)
      : [...current, userId];
    pinnedRoomIds.set(next);
    try {
      await Storage.setItem(ROOM_PINS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 写不进去只丢持久化：本次会话内仍然生效。
    }
    return next.includes(userId);
  }

  /** 登录 / 切号 / 换绑后统一的账号切换副作用：重置镜像、未读与关注同步。 */
  function adoptAccount(next: Account) {
    clearSmallRoomUnlocks();
    followSyncedAt = 0;
    clearPocketFollowed();
    clearMessagesUnread();
    if (!next.loggedIn) void Notifications.closeAll().catch(() => {});
    accountSignal.set(next);
    refreshUnread();
    if (next.loggedIn) void syncFollows().catch(() => {});
    void runUnreadTick();
  }

  /** 只有账号身份真的变化（切号 / 游客 / 主动退出）时才清空会话副作用。 */
  function applyAccount(next: Account): Account {
    if (next.accountId !== accountSignal().accountId) {
      adoptAccount(next);
    } else {
      accountSignal.set(next);
    }
    return next;
  }

  /** 已准备的本地 HTTP-FLV 会话地址；按 liveId 复用，避免仍开着的浮窗 token 失效。 */
  const preparedLiveUrls = new Map<string, string>();
  /** 本会话内已确认下播 / 下架 / 删除的直播：列表与空态轮询据此过滤，避免旧条目回流。 */
  const unavailableLiveIds = signal<Set<string>>(new Set<string>());
  /** 按账号 + 频道的房间草稿；离开房间页再回来仍保留。 */
  const roomDrafts = new Map<string, RoomDraft>();

  return {
    snapshot: (): Snapshot => snapshotSignal(),
    membersSnapshot: (): MembersSnapshot => membersSignal(),
    settingsSnapshot: (): Snapshot["settings"] => settingsSignal(),
    danmakuDisplay(): DanmakuDisplayState {
      const entries = settingsSignal();
      const isOn = (key: DanmakuDisplayKey) =>
        entries.find((item) => item.key === key)?.value !== "off";
      return {
        danmakuShowBadges: isOn("danmakuShowBadges"),
        danmakuShowSkins: isOn("danmakuShowSkins"),
        danmakuShowEntryEffects: isOn("danmakuShowEntryEffects"),
        danmakuShowGiftEffects: isOn("danmakuShowGiftEffects"),
      };
    },
    roomMessageDisplay(): RoomMessageDisplayState {
      const entries = settingsSignal();
      const isOn = (key: RoomMessageDisplayKey) =>
        entries.find((item) => item.key === key)?.value === "on";
      return {
        roomMessageShowAvatarFrames: isOn("roomMessageShowAvatarFrames"),
        roomMessageShowBubbleSkins: isOn("roomMessageShowBubbleSkins"),
        roomMessageShowBackground: isOn("roomMessageShowBackground"),
      };
    },
    remoteConfig: {
      snapshot(): RemoteConfigSnapshotDto {
        return remoteConfigSignal();
      },
      refresh: refreshRemoteConfig,
      async refreshRemote(): Promise<RemoteConfigSnapshotDto> {
        try {
          const next = await backend.refreshRemoteConfig();
          const signature = JSON.stringify(next);
          if (signature !== lastRemoteConfigSignature) {
            lastRemoteConfigSignature = signature;
            remoteConfigSignal.set(next);
          }
          return next;
        } catch {
          return remoteConfigSignal();
        }
      },
    },
    account: (): Account => accountSignal(),
    accountKey,
    accountSessionKey,
    reload,
    setConfig,
    restoreBackup,
    toggleFollow,
    toggleBlock,
    setBlocked,
    setLocalFollow,
    auth: {
      async sendLoginSms(mobile: string, area: string, answer: string | null): Promise<SmsResult> {
        return backend.sendLoginSms(mobile, area, answer);
      },
      async loginWithSms(mobile: string, code: string, area: string): Promise<Account> {
        const next = await backend.loginWithSms(mobile, code, area);
        adoptAccount(next);
        return next;
      },
      async loginWithPassword(mobile: string, password: string): Promise<Account> {
        const next = await backend.loginWithPassword(mobile, password);
        adoptAccount(next);
        return next;
      },
      async loginWithSiguaCode(code: string): Promise<Account> {
        const next = await backend.loginWithSiguaCode(code);
        adoptAccount(next);
        return next;
      },
      async loginWithToken(token: string, mobile: string | null): Promise<Account> {
        const next = await backend.loginWithToken(token, mobile);
        adoptAccount(next);
        return next;
      },
      /** 向口袋服务端校验当前登录态与资料；失效时后端已清理会话。 */
      async verifyLogin(): Promise<VerifyResult> {
        const result = await backend.verifyLogin();
        const snapshot = backend.accountSnapshot();
        if (!snapshot.loggedIn || !result.valid) {
          clearSmallRoomUnlocks();
          followSyncedAt = 0;
          clearPocketFollowed();
          clearMessagesUnread();
        }
        accountSignal.set(snapshot);
        if (!snapshot.loggedIn) refreshUnread();
        return result;
      },
      /** 每日签到（成长值 / 鸡腿 / 鸡翅）。 */
      checkIn(): Promise<CheckInResult> {
        return backend.checkIn();
      },
      async refreshAccount(): Promise<Account> {
        const previousUserId = accountSignal().userId;
        try {
          const next = await backend.refreshAccount();
          if (next.userId !== previousUserId) {
            clearSmallRoomUnlocks();
            clearPocketFollowed();
            clearMessagesUnread();
            accountSignal.set(next);
            // 账号切换后按新身份立即同步；旧请求由 owner 校验与身份键丢弃。
            if (next.loggedIn) void syncFollows().catch(() => {});
          } else {
            accountSignal.set(next);
          }
          refreshUnread();
          return next;
        } catch (error) {
          const fallback = backend.accountSnapshot();
          accountSignal.set(fallback);
          if (!fallback.loggedIn) clearPocketFollowed();
          refreshUnread();
          throw error;
        }
      },
      logoutAccount(): Account {
        const next = backend.logoutAccount();
        clearSmallRoomUnlocks();
        followSyncedAt = 0;
        clearPocketFollowed();
        clearMessagesUnread();
        void Notifications.closeAll().catch(() => {});
        accountSignal.set(next);
        refreshUnread();
        return next;
      },
    },
    accounts: {
      list(): AccountEntry[] {
        return backend.listAccounts();
      },
      switchAccount(id: string): Account {
        return applyAccount(backend.switchAccount(id));
      },
      switchToGuest(): Account {
        return applyAccount(backend.switchToGuest());
      },
      remove(id: string): Account {
        return applyAccount(backend.removeAccount(id));
      },
      async linked(): Promise<LinkedAccountList> {
        return backend.linkedAccounts();
      },
      async switchLinked(userId: string): Promise<Account> {
        const next = await backend.switchLinkedAccount(userId);
        adoptAccount(next);
        return next;
      },
    },
    bilibili: {
      status(): BilibiliCookieStatus {
        return backend.bilibiliCookieStatus();
      },
      save(cookie: string): BilibiliCookieStatus {
        return backend.saveBilibiliCookie(cookie);
      },
      clear(): BilibiliCookieStatus {
        return backend.clearBilibiliCookie();
      },
      validate(): Promise<BilibiliCookieValidation> {
        return backend.validateBilibiliCookie();
      },
      loginQrCreate(): Promise<BilibiliLoginQr> {
        return backend.bilibiliLoginQrCreate();
      },
      loginQrPoll(qrcodeKey: string): Promise<BilibiliLoginPoll> {
        return backend.bilibiliLoginQrPoll(qrcodeKey);
      },
      imageDataUrl(url: string): Promise<string> {
        return backend.bilibiliImageDataUrl(url);
      },
      roomInfos(force = false): Promise<BilibiliRoomInfo[]> {
        return backend.bilibiliRoomInfos(force);
      },
      followedRooms(force = false): Promise<BilibiliFollowedRoom[]> {
        return backend.getBilibiliFollowedLiveRooms(force);
      },
      createLiveStream(
        roomId: number,
        liveId: string,
        forceRefresh = false,
        qn?: number,
      ): Promise<CreateBilibiliLiveStreamResult> {
        return backend.createBilibiliLiveStream(roomId, liveId, forceRefresh, qn);
      },
      stopLiveStream(liveId: string): void {
        try {
          backend.stopLiveStream(liveId);
        } catch {
          // 会话已关闭时停止失败可忽略。
        }
      },
      danmakuStart(roomId: number, subscriber: string): Promise<boolean> {
        return backend.bilibiliDanmakuStart(roomId, subscriber);
      },
      danmakuPoll(roomId: number, subscriber: string): BilibiliDanmakuBatch {
        return backend.bilibiliDanmakuPoll(roomId, subscriber);
      },
      danmakuStop(roomId: number, subscriber: string): void {
        backend.bilibiliDanmakuStop(roomId, subscriber);
      },
    },
    gifts: {
      liveCatalog(liveId: string): Promise<LiveGiftCatalog> {
        return backend.pocketGetLiveGifts(liveId);
      },
      liveBalance(account: string): Promise<number | null> {
        return backend.pocketGetLiveGiftBalance(account);
      },
      liveQuantities(giftId: string): Promise<GiftQuantities> {
        return backend.pocketGetLiveGiftQuantities(giftId);
      },
      sendLive(order: LiveGiftOrder): Promise<GiftSendResult> {
        return backend.pocketSendLiveGift(order);
      },
      roomCatalog(channelId: string): Promise<RoomGiftCatalog> {
        return backend.pocketGetRoomGifts(channelId);
      },
      roomQuantities(giftId: string): Promise<GiftQuantities> {
        return backend.pocketGetRoomGiftQuantities(giftId);
      },
      sendRoom(order: RoomGiftOrder): Promise<GiftSendResult> {
        return backend.pocketSendRoomGift(order);
      },
      review(account: string): Promise<GiftPendingReview | null> {
        return backend.pocketGetLiveGiftReview(account);
      },
      clearReview(account: string, reviewId: string): Promise<void> {
        return backend.pocketClearLiveGiftReview(account, reviewId);
      },
      consumeReminder(account: string): Promise<string | null> {
        return backend.pocketCheckGiftConsumeReminder(account);
      },
      rememberConsumeReminder(account: string): Promise<void> {
        return backend.pocketRememberGiftConsumeReminder(account);
      },
    },
    diagnose(): Promise<DiagnoseItem[]> {
      return backend.netDiagnose();
    },
    settings: {
      /** 打开系统目录选择框（默认下载目录）；取消返回空字符串。 */
      pickDirectory(defaultPath: string | null = null): Promise<string> {
        return backend.pickDirectory(defaultPath);
      },
    },
    follows: {
      sync: syncFollows,
      syncIfStale: syncFollowsIfStale,
      syncedAt: () => followSyncedAt,
      syncing: () => pocketFollowSyncingSignal(),
      pocketIds: (): ReadonlySet<number> => pocketFollowedSignal(),
      pocketLoaded: () => pocketFollowedLoadedSignal(),
      pocketSyncedAt: () => pocketFollowSyncedAtSignal(),
      pocketError: () => pocketFollowErrorSignal(),
      status: (userId?: number) => pocketFollowStatusFor(userId),
      refreshPocket: refreshPocketFollowed,
      followPocket,
      unfollowPocket,
    },
    tasks: {
      snapshot: (): MediaTask[] => mediaTasksSignal(),
      refresh: refreshMediaTasks,
      async startDownload(liveId: string, url: string, filename: string): Promise<MediaTask> {
        const task = await backend.startDownloadTask(liveId, url, filename);
        refreshMediaTasks();
        return task;
      },
      stop(kind: string, liveId: string): MediaTask[] {
        const next = backend.stopMediaTask(kind, liveId);
        applyMediaTasks(next);
        return next;
      },
      remove(kind: string, liveId: string): MediaTask[] {
        const next = backend.removeMediaTask(kind, liveId);
        applyMediaTasks(next);
        return next;
      },
    },
    recordings: {
      status(liveId: string): Recording | null {
        return backend.recordingStatus(liveId);
      },
      async start(liveId: string, filename?: string): Promise<Recording> {
        const next = filename
          ? backend.startRecordingNamed(liveId, filename)
          : backend.startRecording(liveId);
        refreshMediaTasks();
        return next;
      },
      stop(liveId: string): Recording {
        const next = backend.stopRecording(liveId);
        refreshMediaTasks();
        return next;
      },
    },
    live: {
      /** 本地播放器静态运行时基址；媒体服务不可用时返回空串。 */
      playerAssetBaseUrl(): string {
        try {
          return backend.playerAssetBaseUrl();
        } catch {
          return "";
        }
      },
      preparedUrl(liveId: string): string | undefined {
        return preparedLiveUrls.get(liveId);
      },
      rememberPreparedUrl(liveId: string, url: string) {
        preparedLiveUrls.set(liveId, url);
      },
      unavailableIds(): Set<string> {
        return unavailableLiveIds();
      },
      markUnavailable(liveId: string) {
        if (!liveId || unavailableLiveIds().has(liveId)) return;
        const next = new Set(unavailableLiveIds());
        next.add(liveId);
        unavailableLiveIds.set(next);
      },
      fetchFeed(next: string = "0"): Promise<LiveFeed> {
        return backend.fetchLiveFeed(next);
      },
      fetchPlaybacks(
        next: string = "0",
        filter: { userId?: string; teamId?: string; groupId?: string } = {},
      ): Promise<LiveFeed> {
        return backend.fetchLivePlaybacks(
          next,
          filter.userId ?? "0",
          filter.teamId ?? "0",
          filter.groupId ?? "0",
        );
      },
      fetchDetail(liveId: string): Promise<LiveDetail> {
        return backend.fetchLiveDetail(liveId);
      },
      preparePlayback(liveId: string): Promise<LivePlayback> {
        return backend.prepareLivePlayback(liveId);
      },
      preparePlaybackBundle(liveId: string): Promise<LivePlaybackBundle> {
        return backend.prepareLivePlaybackBundle(liveId);
      },
      prepareReplay(liveId: string, datePrefix: string): Promise<LiveReplay> {
        return backend.prepareLiveReplay(liveId, datePrefix);
      },
      prepareReplayBundle(liveId: string, datePrefix: string): Promise<LiveReplayBundle> {
        return backend.prepareLiveReplayBundle(liveId, datePrefix);
      },
      fetchChatroomId(liveId: string): Promise<string> {
        return backend.fetchLiveChatroomId(liveId);
      },
      /** 下载回放弹幕原文（LRC 风格文本），由前端解析后注入回放播放器。 */
      fetchBarrage(url: string): Promise<string> {
        return backend.fetchLiveBarrage(url);
      },
      /** 直播结束复盘（live/result）；未登录 / 接口失败由调用方降级简版结束卡。 */
      fetchResult(liveId: string): Promise<LiveResult> {
        return backend.fetchLiveResult(liveId);
      },
      connectChatroom(liveId: string, chatroomId: string): Promise<LiveChatroomBatch> {
        return backend.connectLiveChatroom(liveId, chatroomId);
      },
      pollChatroom(chatroomId: string): LiveChatroomBatch {
        return backend.pollLiveChatroom(chatroomId);
      },
      sendBarrage(chatroomId: string, liveId: string, text: string): Promise<LiveChatroomSendResult> {
        return backend.sendLiveBarrage(chatroomId, liveId, text);
      },
      disconnectChatroom(chatroomId: string): void {
        backend.disconnectLiveChatroom(chatroomId);
      },
      setPreventSleep(owner: string, enabled: boolean): boolean {
        return backend.setPreventSleep(owner, enabled);
      },
      bubbleSkin(url: string): Promise<PocketBubbleSkinDto | null> {
        return backend.pocketBubbleSkin(url);
      },
      entryEffect(url: string): Promise<string | null> {
        return backend.pocketEntryEffect(url);
      },
      giftEffect(
        zipPath: string,
        zipMd5?: string | null,
        playTime?: number | null,
        giftName?: string | null,
      ): Promise<PocketGiftEffectAssetDto | null> {
        return backend.pocketGiftEffect(
          zipPath,
          zipMd5 ?? null,
          playTime ?? null,
          giftName ?? null,
        );
      },
    },
    shows: {
      fetchOpenShows(): Promise<ShowFeed> {
        return backend.fetchOpenShows();
      },
      fetchOpenShowPage(groupId: number, next: string = "0", record: boolean): Promise<ShowPage> {
        return backend.fetchOpenShowPage(groupId, next, record);
      },
      prepareOpenShowPlayback(liveId: string): Promise<LivePlayback> {
        return backend.prepareOpenShowPlayback(liveId);
      },
      fetchOpenShowDetail(liveId: string): Promise<ShowDetail> {
        return backend.fetchOpenShowDetail(liveId);
      },
    },
    albums: {
      fetchCatalog(): Promise<AlbumCatalog> {
        return backend.fetchMusicAlbums();
      },
      fetchOfficialVideos(
        ctime: number = 0,
        typeId: number = 0,
        groupId: number = 0,
        limit: number = 30,
      ): Promise<OfficialVideoPageDto> {
        return backend.fetchOfficialVideos(ctime, typeId, groupId, limit);
      },
      fetchOfficialVideoDetail(resId: string | number): Promise<OfficialVideoDetailDto> {
        return backend.fetchOfficialVideoDetail(String(resId));
      },
      fetchOfficialSiteVideos(gid: number): Promise<OfficialSiteVideoGroupDataDto> {
        return backend.fetchOfficialSiteVideos(gid);
      },
    },
    unread: {
      snapshot(): UnreadBatch {
        return unreadSignal();
      },
      alertsMap(): Record<number, { room: boolean; small?: boolean; live: boolean }> {
        const list = unreadSignal().alerts ?? [];
        const out: Record<number, { room: boolean; small?: boolean; live: boolean }> = {};
        for (const entry of list) {
          const uid = Number(entry.userId);
          if (!Number.isFinite(uid) || uid <= 0) continue;
          if (!entry.room && !entry.live && entry.small !== true) continue;
          out[uid] = {
            room: Boolean(entry.room),
            ...(entry.small !== undefined ? { small: Boolean(entry.small) } : {}),
            live: Boolean(entry.live),
          };
        }
        return out;
      },
      alertsFor(userId: number): { room: boolean; small?: boolean; live: boolean } {
        const list = unreadSignal().alerts ?? [];
        const found = list.find((entry) => Number(entry.userId) === userId);
        if (!found) return { room: false, live: false };
        return {
          room: Boolean(found.room),
          ...(found.small !== undefined ? { small: Boolean(found.small) } : {}),
          live: Boolean(found.live),
        };
      },
      async setAlerts(userId: number, prefs: RoomAlertPrefs): Promise<void> {
        await backend.setRoomAlerts(accountKey(), userId, prefs);
        refreshUnread();
      },
      alertMembers(): RoomAlertMember[] {
        try {
          return backend.roomAlertMembers();
        } catch {
          return [];
        }
      },
      setViewing(userId: number | null, kind: "room" | "small" = "room"): void {
        try {
          if (backend.setRoomViewing(userId, kind)) refreshUnread();
        } catch {
          // 观看态标记失败不影响浏览
        }
      },
      invalidateSmallChannel(userId: number): boolean {
        try {
          return backend.invalidateSmallChannel(userId);
        } catch {
          return false;
        }
      },
      refresh: refreshUnread,
      tick: runUnreadTick,
      markRead: markRoomRead,
      markAllRead(): Promise<{ rooms: number; channels: number }> {
        return backend.markAllRead();
      },
      /** 查询 / 按需发现某成员的小房间频道；未发现返回 null。 */
      async refreshSmallChannel(userId: number, force = false): Promise<RoomSmallChannel | null> {
        try {
          return await backend.refreshSmallChannel(userId, force);
        } catch {
          return null;
        }
      },
    },
    alerts: {
      async tick(mainWindowFocused: boolean): Promise<RoomAlertTickResult> {
        const res = await backend.tickRoomAlerts(mainWindowFocused);
        if (res.unreadChanged) refreshUnread();
        return res;
      },
      resolveClick(notificationId: string): Promise<RoomAlertClickRoute | null> {
        return backend.resolveRoomAlertClick(notificationId);
      },
      sendTest(userId: number, kind: "room" | "small" = "room", name = ""): RoomAlertNotice {
        return backend.sendTestRoomAlert(userId, kind, name || null);
      },
    },
    dev: {
      isDebug(): boolean {
        try {
          return Boolean(appInfo().development) || backend.isDebugBuild();
        } catch {
          return Boolean(appInfo().development);
        }
      },
      copyPocketToken(): DevCopyTokenResult {
        return backend.devCopyPocketToken();
      },
      listChatrooms(): DevChatroomSession[] {
        try {
          return backend.devListPocketChatrooms();
        } catch {
          return [];
        }
      },
      injectRaw(rawJson: string, chatroomId?: string): DevInjectRawResult {
        return backend.devInjectPocketRaw(rawJson, chatroomId || null);
      },
      getDanmakuCapture(): DevDanmakuCaptureState {
        try {
          return backend.devGetPocketDanmakuCapture();
        } catch {
          return { enabled: false, file: "" };
        }
      },
      setDanmakuCapture(enabled: boolean): DevDanmakuCaptureState {
        return backend.devSetPocketDanmakuCapture(enabled);
      },
    },
    messages: {
      unread: () => unreadMessagesSignal(),
      refreshUnread: refreshMessagesUnread,
      setUnread: setMessagesUnread,
      fetchConversations(lastTime = 0): Promise<PocketMessagePage> {
        return backend.pocketGetConversations(lastTime);
      },
      fetchMessages(targetUserId: string, lastTime = 0): Promise<PocketMessagePage> {
        return backend.pocketGetConversationMessages(targetUserId, lastTime);
      },
    },
    fanpai: {
      costs(memberId: string): Promise<PocketFanpaiCost[]> {
        return backend.pocketGetFanpaiCosts(memberId);
      },
      submit(input: PocketFanpaiQuestionInput): Promise<PocketFanpaiResult> {
        return backend.pocketSubmitFanpaiQuestion(input);
      },
      speakPermission(fresh = false, fanpai = false): Promise<SpeakPermission> {
        return backend.pocketGetSpeakPermission(fresh, fanpai);
      },
    },
    rooms: {
      drafts: roomDrafts,
      pins: {
        load: loadRoomPins,
        snapshot: (): number[] => pinnedRoomIds(),
        isPinned: isRoomPinned,
        toggle: toggleRoomPin,
      },
      fetchMap(): Promise<RoomMapEntry[]> {
        return backend.fetchRoomMap();
      },
      fetchCachedMap(): RoomMapEntry[] {
        return backend.fetchRoomMapCached();
      },
      fetchOverview(userId: number): Promise<RoomOverview> {
        return backend.fetchRoomOverview(userId);
      },
      fetchChannel(userId: number): Promise<RoomChannelRef | null> {
        return backend.fetchRoomChannel(userId);
      },
      deleteMessage(channelId: string, msgIdClient: string, msgTime: number): Promise<void> {
        return backend.deleteRoomMessage(channelId, msgIdClient, msgTime);
      },
      albumDownload(
        sources: RoomAlbumDownloadSource[],
        filterSmall: boolean,
      ): Promise<RoomAlbumDownloadResult> {
        return backend.roomAlbumDownload(sources, filterSmall);
      },
      albumProgress(): RoomAlbumDownloadProgress {
        return backend.roomAlbumProgress();
      },
      fetchServerDetail(serverId: string, force = false): Promise<RoomServerDetail> {
        return backend.fetchRoomServerDetail(serverId, force);
      },
      fetchServerIcons(serverIds: string[]): Promise<RoomServerIcon[]> {
        return backend.roomServerIcons(serverIds);
      },
      fetchCachedServerIcons(serverIds: string[]): RoomServerIcon[] {
        return backend.roomServerIconsCached(serverIds);
      },
      fetchPermissions(channelId: string): Promise<RoomPermission | null> {
        return backend.roomPermissions(channelId);
      },
      async inspectChannel(channelId: string, force = false): Promise<RoomChannelStateDto> {
        const state = await backend.inspectRoomChannel(channelId, force);
        refreshUnread();
        return state;
      },
      downloadImage(url: string, stem: string): Promise<DownloadedImage> {
        return backend.downloadImage(url, stem);
      },
      fetchMessages(channelId: string, serverId: string, scope: string, nextTime: number): Promise<RoomMessages> {
        return backend.fetchRoomMessages(channelId, serverId, scope, nextTime);
      },
      fetchQChatHistory(
        serverId: string,
        channelId: string,
        beginTime: number,
        endTime: number,
        excludeMsgId: string,
        limit: number,
        reverse: boolean,
      ): Promise<import("desktop48-native").RoomQChatHistoryPage> {
        return backend.pocketRoomQchatHistory(serverId, channelId, beginTime, endTime, excludeMsgId, limit, reverse);
      },
      fetchQuestion(channelId: string): Promise<RoomQuestion | null> {
        return backend.roomQuestion(channelId);
      },
      fetchGate(channelId: string): Promise<RoomGate | null> {
        return backend.roomGate(channelId);
      },
      checkAnswer(channelId: string, questionId: string, answer: string): Promise<RoomAnswerResult> {
        return backend.checkRoomAnswer(channelId, questionId, answer);
      },
      isUnlocked(channelId: string, questionId?: string): boolean {
        return isSmallRoomUnlocked(channelId, questionId);
      },
      unlock(channelId: string, questionId = "") {
        markSmallRoomUnlocked(channelId, questionId);
      },
      forgetUnlock(channelId: string) {
        forgetSmallRoomUnlock(channelId);
      },
      sendMessage(
        serverId: string,
        channelId: string,
        text: string,
        reply: RoomReplyTarget | null,
      ): Promise<RoomSendResult> {
        return backend.sendRoomMessage(serverId, channelId, text, reply);
      },
      connectRealtime(
        serverId: string,
        channelId: string,
        readOnly = false,
        forceReconnect = false,
      ): Promise<RoomRealtimeStatus> {
        return backend.connectRoomRealtime(serverId, channelId, readOnly, forceReconnect);
      },
      pollRealtime(): RoomRealtimeBatch {
        return backend.pollRoomRealtime();
      },
      disconnectRealtime(): RoomRealtimeStatus {
        return backend.disconnectRoomRealtime();
      },
      fetchBubbleSkin(bubbleId: string): Promise<PocketRoomBubbleSkinDto | null> {
        return backend.pocketRoomBubbleSkin(bubbleId);
      },
    },
  };
}

export type AppStore = ReturnType<typeof createAppStore>;
