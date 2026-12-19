import { View } from "nsh";
import type { AppStore } from "../../app/store";
import { excludeMembers, type MemberRecord } from "./member-view";
import { MemberDetailModal } from "./MemberDetailModal";
import { toggleMemberBlockForProfile, toggleMemberFollowForProfile } from "./member-profile-actions";
import { showToast } from "../../shared/ui/toast";

/**
 * 应用级成员资料弹窗：直播/回放/房间页点成员时直接覆盖在当前页上，
 * 不切到成员页，返回时保留原页面滚动与播放状态（对应原版页面内 MemberDetailCard）。
 */
export function MemberProfileOverlay(props: {
  store: AppStore;
  userId: () => number | null;
  onClose: () => void;
  onOpenPlaybacks?: (userId?: number) => void;
  onOpenRoom?: (userId: number) => void;
}) {
  const selected = (): MemberRecord | null => {
    const id = props.userId();
    if (id === null || !Number.isFinite(id)) return null;
    return excludeMembers(props.store.membersSnapshot().members).find((member) => member.userId === id) ?? null;
  };

  function applyFeedback(feedback: { message: string; error: string }) {
    if (feedback.error) showToast(feedback.error, "error");
    else if (feedback.message) showToast(feedback.message, "success");
  }

  async function toggleFollow() {
    const member = selected();
    if (!member) return;
    const feedback = await toggleMemberFollowForProfile(props.store, member, () => {
      showToast("正在重试同步口袋关注…", "info");
    }, "detail");
    applyFeedback(feedback);
  }

  function toggleBlock() {
    const member = selected();
    if (!member) return;
    applyFeedback(toggleMemberBlockForProfile(props.store, member, "detail"));
  }

  function handleClose() {
    props.onClose();
  }

  return (
    <View>
      <If when={selected() !== null}>
        <MemberDetailModal
          member={selected}
          hasPrev={() => false}
          hasNext={() => false}
          onClose={handleClose}
          onPrev={() => {}}
          onNext={() => {}}
          onToggleFollow={() => { void toggleFollow(); }}
          followState={() => {
            const member = selected();
            return member ? props.store.follows.status(member.userId) : "";
          }}
          onToggleBlock={toggleBlock}
          onOpenPlaybacks={props.onOpenPlaybacks}
          hasRoomProbe={(userId) => props.store.rooms.fetchChannel(userId).then((channel) => !!channel && channel.channelId !== "" && channel.serverId !== "")}
          onOpenRoom={props.onOpenRoom ? () => {
            const id = props.userId();
            if (id !== null) props.onOpenRoom?.(id);
          } : undefined}
        />
      </If>
    </View>
  );
}
