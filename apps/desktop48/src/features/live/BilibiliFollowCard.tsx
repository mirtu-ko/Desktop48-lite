import { Image, Text, View, signal } from "nsh";
import type { BilibiliFollowedRoom } from "desktop48-native";
import { Button } from "../../shared/ui/button";
import { MOTION_SURFACE } from "../../shared/ui/chrome";
import { formatBilibiliOnline } from "./bilibili-room";

/** 渲染层兜底协议：B 站接口偶尔返回 http / 协议相对地址。 */
function normalizeImageUrl(raw: string): string {
  const url = raw.trim();
  if (!url) return "";
  if (url.startsWith("//")) return `https:${url}`;
  return url.replace(/^http:\/\//i, "https://");
}

/** B 站「关注的直播」卡片（封面 / 直播中 / 在线人数 / 头像 / 标题 / 主播 / 分区）。 */
export function BilibiliFollowCard(props: {
  room: BilibiliFollowedRoom;
  onOpen: () => void;
  /** 直连图床 403 时走主进程带 B 站 Referer 取图（不传则只显示占位）。 */
  loadImageDataUrl?: (url: string) => Promise<string>;
}) {
  const hovered = signal(false);
  const coverFailed = signal(false);
  const avatarFailed = signal(false);
  const coverDataUrl = signal("");
  const avatarDataUrl = signal("");
  let coverSeq = 0;
  let avatarSeq = 0;
  const cover = () => normalizeImageUrl(props.room.cover || props.room.face);
  const avatar = () => normalizeImageUrl(props.room.face);
  const coverDisplay = () => coverDataUrl() || cover();
  const avatarDisplay = () => avatarDataUrl() || avatar();
  const online = () => formatBilibiliOnline(props.room.online);
  const initial = () => (props.room.uname || props.room.title || "B").slice(0, 1);

  async function loadCoverViaProxy() {
    const loader = props.loadImageDataUrl;
    const src = cover();
    if (!loader || !src) return;
    const seq = ++coverSeq;
    try {
      const data = await loader(src);
      if (seq !== coverSeq || !data) return;
      coverDataUrl.set(data);
      coverFailed.set(false);
    } catch {
      if (seq === coverSeq) coverFailed.set(true);
    }
  }

  async function loadAvatarViaProxy() {
    const loader = props.loadImageDataUrl;
    const src = avatar();
    if (!loader || !src) return;
    const seq = ++avatarSeq;
    try {
      const data = await loader(src);
      if (seq !== avatarSeq || !data) return;
      avatarDataUrl.set(data);
      avatarFailed.set(false);
    } catch {
      if (seq === avatarSeq) avatarFailed.set(true);
    }
  }
  return (
    <Button
      testID={`bilibili-card-${props.room.roomId}`}
      accessibilityLabel={`bilibili-card-${props.room.roomId}`}
      onPress={props.onOpen}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      class={`overflow-hidden ${MOTION_SURFACE}`}
      style={{
        flex: 1,
        minWidth: 0,
        borderRadius: 14,
        backgroundColor: "#ffffff",
        borderWidth: 1,
        borderColor: hovered() ? "rgba(0,161,214,0.34)" : "rgba(116,103,199,0.10)",
        boxShadow: hovered()
          ? [{ x: 0, y: 8, blur: 22, spread: -6, color: "rgba(0,161,214,0.28)" }]
          : [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" }],
        transform: hovered() ? "translateY(-3px)" : undefined,
      }}
    >
      <View style={{ width: "100%", aspectRatio: 25 / 12, backgroundColor: "#e6f7fd", position: "relative", overflow: "hidden" }}>
        <If when={coverDisplay() !== "" && !coverFailed()}>
          <Image
            src={coverDisplay()}
            onError={() => {
              coverFailed.set(true);
              void loadCoverViaProxy();
            }}
            style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, width: "100%", height: "100%", objectFit: "cover" }}
          />
        </If>
        <If when={coverDisplay() === "" || coverFailed()}>
          <View class="items-center justify-center" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, paddingLeft: 16, paddingRight: 16 }}>
            <Text style={{ fontSize: 15, lineHeight: 21, color: "#68617c", textAlign: "center", numberOfLines: 2 }}>
              {props.room.title || props.room.uname}
            </Text>
          </View>
        </If>
        <View style={{ position: "absolute", left: 10, bottom: 10, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 4, backgroundColor: "#00a1d6" }}>
          <Text style={{ fontSize: 12, fontWeight: 600, lineHeight: 14, color: "#ffffff" }}>直播中</Text>
        </View>
        <If when={online() !== ""}>
          <View style={{ position: "absolute", right: 8, bottom: 8, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 4, backgroundColor: "rgba(0,0,0,0.70)" }}>
            <Text style={{ fontSize: 12, lineHeight: 14, color: "#ffffff" }}>{online()}</Text>
          </View>
        </If>
      </View>
      <View class="flex-row items-center" style={{ paddingLeft: 11, paddingRight: 11, paddingTop: 9, paddingBottom: 10, gap: 9 }}>
        <View class="items-center justify-center rounded-full overflow-hidden" style={{ width: 36, height: 36, flexShrink: 0, backgroundColor: "#00a1d6" }}>
          <If when={avatarDisplay() !== "" && !avatarFailed()}>
            <Image
              src={avatarDisplay()}
              onError={() => {
                avatarFailed.set(true);
                void loadAvatarViaProxy();
              }}
              style={{ width: 36, height: 36, borderRadius: 999, objectFit: "cover" }}
            />
          </If>
          <If when={avatarDisplay() === "" || avatarFailed()}>
            <Text style={{ fontSize: 15, fontWeight: 600, color: "#ffffff" }}>{initial()}</Text>
          </If>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ fontSize: 14, fontWeight: 500, lineHeight: 20, color: hovered() ? "#0086b3" : "#1f1b2e", numberOfLines: 1 }}>
            {props.room.title || props.room.uname}
          </Text>
          <View class="flex-row items-center" style={{ gap: 6 }}>
            <Text style={{ fontSize: 12, color: "#68617c", numberOfLines: 1 }}>{props.room.uname}</Text>
            <If when={props.room.areaName !== ""}>
              <Text style={{ fontSize: 11, color: "#8e87a3", numberOfLines: 1 }}>{props.room.areaName}</Text>
            </If>
          </View>
        </View>
      </View>
    </Button>
  );
}
