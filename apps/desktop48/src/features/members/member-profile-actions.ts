import type { AppStore } from "../../app/store";
import type { MemberRecord } from "./member-view";
import { trackEvent } from "../../shared/lib/umami";

export interface MemberActionFeedback {
  message: string;
  error: string;
  /** 名单已变化，调用方需要按自己的列表上下文校正选中成员。 */
  refresh: boolean;
}

/** 成员资料卡关注：同步中拒绝、同步失败只重试、已屏蔽先解除；与成员页规则一致。 */
export type MemberActionFrom = "card" | "detail";

function memberStarName(member: MemberRecord): string {
  return member.name || member.stageName || "";
}

export async function toggleMemberFollowForProfile(
  store: AppStore,
  member: MemberRecord,
  onRetryStart?: () => void,
  from: MemberActionFrom = "card",
): Promise<MemberActionFeedback> {
  const followState = store.follows.status(member.userId);
  if (followState === "同步中") {
    return { message: "口袋关注同步中，请稍候…", error: "", refresh: false };
  }
  if (followState === "重试同步") {
    onRetryStart?.();
    try {
      await store.follows.sync();
      return { message: "口袋关注已重新同步", error: "", refresh: true };
    } catch (error) {
      return {
        message: "",
        error: `口袋关注同步失败：${store.follows.pocketError() || String(error)}`,
        refresh: false,
      };
    }
  }
  const result = store.toggleFollow(member);
  if (!result.ok) {
    return { message: "", error: `写入数据目录失败：${result.error}`, refresh: false };
  }
  const { wasBlocked, wasFollowed } = result;
  if (wasBlocked && wasFollowed) {
    // 点击落在「解除屏蔽」上，关注态未变，按屏蔽操作记账。
    trackEvent("member:block", { action: "unblock", from });
    return { message: `已解除屏蔽 ${member.name} · 关注保持`, error: "", refresh: true };
  }
  const willFollow = wasBlocked || !wasFollowed;
  trackEvent("member:follow", {
    action: willFollow ? "follow" : "unfollow",
    from,
    starName: memberStarName(member),
  });
  if (wasBlocked) {
    return { message: `已解除屏蔽并关注 ${member.name}`, error: "", refresh: true };
  }
  return {
    message: wasFollowed ? `已在数据目录取消关注 ${member.name}` : `已在数据目录关注 ${member.name}`,
    error: "",
    refresh: true,
  };
}

export function toggleMemberBlockForProfile(
  store: AppStore,
  member: MemberRecord,
  from: MemberActionFrom = "card",
): MemberActionFeedback {
  const result = store.toggleBlock(member);
  if (!result.ok) {
    return { message: "", error: `写入数据目录失败：${result.error}`, refresh: false };
  }
  trackEvent("member:block", { action: result.blocked ? "block" : "unblock", from });
  return {
    message: result.blocked ? `已在数据目录屏蔽 ${member.name}（不取消关注）` : `已解除屏蔽 ${member.name}`,
    error: "",
    refresh: true,
  };
}
