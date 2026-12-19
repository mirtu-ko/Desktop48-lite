import { Image, Scroll, Text, View, effect, openUrl, signal, windowSize, type KeyEvent, type PressEvent } from "nsh";
import { Dialog } from "nsh/base";
import { Button } from "../../shared/ui/button";
import { UI_ICONS } from "../../shared/ui/icons";
import { MODAL_BACKDROP, MOTION_SURFACE } from "../../shared/ui/chrome";
import {
  formatBirthday,
  formatBirthdayCountdown,
  memberDaysUntilBirthday,
  memberExperienceText,
  memberInitial,
  memberTags,
  memberTeamAccent,
  memberWeiboLabel,
  memberWeiboUrl,
  type MemberRecord,
} from "./member-view";

type IconSource = (typeof UI_ICONS)[keyof typeof UI_ICONS];

const CARD_MAX_WIDTH = 980;
const CARD_MAX_HEIGHT = 660;

function parseHex(hex: string): [number, number, number] {
  const raw = (hex || "#7467c7").replace("#", "");
  const full = raw.length === 3 ? raw.split("").map((char) => char + char).join("") : raw.padEnd(6, "0");
  return [
    Number.parseInt(full.slice(0, 2), 16) || 0,
    Number.parseInt(full.slice(2, 4), 16) || 0,
    Number.parseInt(full.slice(4, 6), 16) || 0,
  ];
}

function hexOf(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0")).join("")}`;
}

function mixWhite(hex: string, weight: number): string {
  const [r, g, b] = parseHex(hex);
  return hexOf(r * weight + 255 * (1 - weight), g * weight + 255 * (1 - weight), b * weight + 255 * (1 - weight));
}

function mixBlack(hex: string, weight: number): string {
  const [r, g, b] = parseHex(hex);
  return hexOf(r * weight, g * weight, b * weight);
}

function alphaHex(hex: string, alpha: number): string {
  const [r, g, b] = parseHex(hex);
  return `rgba(${r},${g},${b},${alpha})`;
}

function shortTeam(team: string): string {
  return (team || "").replace(/^TEAM\s+/i, "").trim();
}

export function MemberDetailModal(props: {
  member: () => MemberRecord | null;
  hasPrev: () => boolean;
  hasNext: () => boolean;
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
  onToggleFollow: () => void;
  followState: () => string;
  onToggleBlock: () => void;
  onOpenPlaybacks?: (userId?: number) => void;
  onOpenRoom?: () => void;
  hasRoomProbe?: (userId: number) => Promise<boolean>;
}) {
  const roomProbe = signal<{ userId: number; hasRoom: boolean } | null>(null);
  let roomProbeSeq = 0;
  effect(() => {
    const id = member()?.userId ?? 0;
    const probe = props.hasRoomProbe;
    if (!probe || props.onOpenRoom === undefined || id <= 0) return;
    const cached = roomProbe();
    if (cached && cached.userId === id) return;
    const mine = ++roomProbeSeq;
    void probe(id)
      .then((hasRoom) => {
        if (mine === roomProbeSeq) roomProbe.set({ userId: id, hasRoom });
      })
      .catch(() => {
        if (mine === roomProbeSeq) roomProbe.set({ userId: id, hasRoom: false });
      });
    return () => {
      if (mine === roomProbeSeq) roomProbeSeq += 1;
    };
  });
  const hasRoom = () => {
    const id = member()?.userId ?? 0;
    const probe = roomProbe();
    return props.onOpenRoom !== undefined && id > 0 && probe?.userId === id && probe.hasRoom;
  };
  const photoState = signal<{ memberId: number; index: number; failed: Set<string>; avatarFailed: boolean }>({
    memberId: 0,
    index: 0,
    failed: new Set<string>(),
    avatarFailed: false,
  });

  const member = (): MemberRecord => props.member() as MemberRecord;
  const accent = () => memberTeamAccent(member());
  const currentPhotoState = () => {
    const id = member()?.userId ?? 0;
    const state = photoState();
    if (state.memberId === id) return state;
    return { memberId: id, index: 0, failed: new Set<string>(), avatarFailed: false };
  };

  const cardWidth = () => Math.min(CARD_MAX_WIDTH, Math.round(windowSize().width * 0.92));
  const cardHeight = () => Math.min(CARD_MAX_HEIGHT, Math.round(windowSize().height * 0.86));

  const openedAt = Date.now();

  const handleOverlayPress = (event: PressEvent) => {
    // Ignore the press that opened the dialog while it is still mounting.
    if (Date.now() - openedAt < 260) return;
    const screen = windowSize();
    const width = cardWidth();
    const height = cardHeight();
    const left = (screen.width - width) / 2;
    const top = (screen.height - height) / 2;
    const x = event.pagePosition.x;
    const y = event.pagePosition.y;
    if (x < left || x > left + width || y < top || y > top + height) props.onClose();
  };
  const portraitWidth = () => Math.max(220, Math.min(380, Math.round(cardWidth() * 0.38)));
  const mainHeight = () => Math.max(300, cardHeight() - 54);
  const arrowTop = () => Math.max(70, Math.round(mainHeight() / 2 - 15));

  const photos = (): string[] => {
    const current = member();
    if (!current) return [];
    const failed = currentPhotoState().failed;
    return current.photos.filter((url) => url !== "" && !failed.has(url));
  };
  const photoCount = () => photos().length;
  const activePhotoIndex = () => (photoCount() > 0 ? currentPhotoState().index % photoCount() : 0);
  const portraitUrl = (): string => {
    const current = member();
    if (!current) return "";
    if (photoCount() > 0) return photos()[activePhotoIndex()];
    if (current.avatarUrl !== "" && !currentPhotoState().avatarFailed) return current.avatarUrl;
    return "";
  };

  function stepPhoto(delta: number) {
    const count = photoCount();
    if (count <= 1) return;
    const state = currentPhotoState();
    photoState.set({ ...state, index: (activePhotoIndex() + delta + count) % count });
  }

  function markPhotoFailed(url: string) {
    if (url === "") return;
    const state = currentPhotoState();
    const next = new Set(state.failed);
    next.add(url);
    photoState.set({ ...state, failed: next, index: 0 });
  }

  function markAvatarFailed() {
    const state = currentPhotoState();
    photoState.set({ ...state, avatarFailed: true });
  }

  function handleKeyDown(event: KeyEvent) {
    if (event.isComposing) return;
    const key = (event.key || "").toLowerCase();
    if (key === "arrowleft") {
      stepPhoto(-1);
    } else if (key === "arrowright") {
      stepPhoto(1);
    } else if (key === "arrowup") {
      if (props.hasPrev()) props.onPrev();
    } else if (key === "arrowdown") {
      if (props.hasNext()) props.onNext();
    } else if (key === "f") {
      if (member()?.userId) props.onToggleFollow();
    } else if (key === "b") {
      if (member()?.userId) props.onToggleBlock();
    }
  }

  const teamText = () => shortTeam(member()?.team || "") || member()?.group || "未分组";
  const subLine = () => {
    const current = member();
    if (!current) return "";
    return [current.stageName, current.group].filter((part) => part !== "").join(" · ");
  };
  const statusMeta = () => {
    const status = member()?.status;
    if (status === 2) return { label: "暂休", color: "#b45d06", background: "#fdf6ec", border: "#f1dcc0" };
    if (status === 3) return { label: "退团", color: "#68617c", background: "#f4f4f5", border: "#e4e4e7" };
    return { label: "在团", color: "#4b8a28", background: "#f0f9eb", border: "#d5e8c8" };
  };
  const isBirthdayToday = () => memberDaysUntilBirthday(member()?.birthday || "") === 0;
  const weiboUrl = () => {
    const current = props.member();
    return current ? memberWeiboUrl(current) : "";
  };
  const weiboLabel = () => {
    const current = props.member();
    return current ? memberWeiboLabel(current) : "";
  };

  const statItems = (): { label: string; value: string; icon?: IconSource; tone: "normal" | "rank" | "gold" }[] => {
    const current = member();
    if (!current) return [];
    const items: { label: string; value: string; icon?: IconSource; tone: "normal" | "rank" | "gold" }[] = [];
    if (current.ranking) {
      items.push({ label: "总选排名", value: `第 ${current.ranking} 名`, icon: UI_ICONS.crown, tone: "rank" });
    }
    if (current.periodName) items.push({ label: "期数", value: current.periodName, tone: "normal" });
    if (current.height) items.push({ label: "身高", value: `${current.height}cm`, tone: "normal" });
    const days = memberDaysUntilBirthday(current.birthday || "");
    if (days !== null) {
      items.push({
        label: "下次生日",
        value: formatBirthdayCountdown(current.birthday),
        icon: UI_ICONS.cake,
        tone: days === 0 ? "gold" : "normal",
      });
    }
    return items;
  };

  const profileItems = () => {
    const current = member();
    if (!current) return [] as { label: string; value: string }[];
    return [
      { label: "生日", value: current.birthday ? formatBirthday(current.birthday) : "" },
      { label: "星座", value: current.constellation || "" },
      { label: "血型", value: current.bloodType || "" },
      { label: "出生地", value: current.birthplace || "" },
      { label: "入团时间", value: current.joinTime || "" },
      { label: "所属公司", value: current.company || "" },
    ].filter((item) => item.value !== "");
  };

  const specialtyTags = () => memberTags(member()?.specialty || "");
  const hobbyTags = () => memberTags(member()?.hobbies || "");
  const experienceLines = () => {
    const raw = member()?.experience || "";
    if (raw.trim() === "") return [] as string[];
    const text = memberExperienceText(raw);
    if (text === "—") return [] as string[];
    return text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  };

  const followActive = () => member()?.followed === true && member()?.blocked !== true;
  const followedRaw = () => member()?.followed === true;
  const blocked = () => member()?.blocked === true;

  return (
    <Dialog
      open
      animation="fade"
      testID="member-detail-dialog"
      accessibilityLabel="成员资料"
      closeOnEscape
      onCancel={props.onClose}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      style={{ flex: 1, width: "100%", height: "100%", alignItems: "center", justifyContent: "center", padding: 0, backgroundColor: "transparent" }}
      backdropStyle={MODAL_BACKDROP}
    >
      <View
        testID="member-detail-overlay"
        onPress={handleOverlayPress}
        style={{ flex: 1, width: "100%", height: "100%", alignItems: "center", justifyContent: "center" }}
      >
      <View
        testID="member-detail"
        class="flex-col overflow-hidden"
        onKeyDown={handleKeyDown}
        style={{
          width: cardWidth(),
          height: cardHeight(),
          borderRadius: 18,
          backgroundColor: "#ffffff",
          borderWidth: 1,
          borderColor: "#e3dff0",
          boxShadow: [{ x: 0, y: 14, blur: 38, spread: 0, color: "rgba(55,42,108,0.14)" }],
        }}
      >
        <View class="flex-row flex-1 min-h-0">
          {/* Left: portrait, scrims, photo nav, identity */}
          <View
            style={{
              width: portraitWidth(),
              position: "relative",
              overflow: "hidden",
              backgroundColor: accent(),
            }}
          >
            <If when={member() !== null}>
              <If when={portraitUrl() !== ""}>
                <Image
                  src={portraitUrl()}
                  style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "center 22%" }}
                  onError={() => {
                    const url = portraitUrl();
                    if (photoCount() > 0) markPhotoFailed(url);
                    else markAvatarFailed();
                  }}
                />
              </If>
              <If when={portraitUrl() === ""}>
                <View
                  class="items-center justify-center"
                  style={{ width: "100%", height: "100%", backgroundImage: `linear-gradient(150deg, ${mixWhite(accent(), 0.55)}, ${accent()})` }}
                >
                  <Text style={{ fontSize: 76, fontWeight: 700, color: "rgba(255,255,255,0.9)" }}>{member() ? memberInitial(member()) : "?"}</Text>
                </View>
              </If>

              <View
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: 0,
                  bottom: 0,
                  pointerEvents: "none",
                  backgroundImage:
                    "linear-gradient(180deg, rgba(20,18,32,0.34) 0%, rgba(20,18,32,0) 26%, rgba(20,18,32,0) 44%, rgba(20,18,32,0.82) 100%)",
                }}
              />

              <If when={followedRaw() || blocked()}>
                <View
                  class="flex-row items-center"
                  style={{
                    position: "absolute",
                    left: 12,
                    top: 12,
                    height: 24,
                    gap: 4,
                    paddingLeft: 10,
                    paddingRight: 10,
                    borderRadius: 999,
                    backgroundColor: followedRaw() ? "#e5a00d" : "#f56c6c",
                  }}
                >
                  <Image
                    src={followedRaw() ? UI_ICONS.starFilled : UI_ICONS.eyeOff}
                    style={{ width: 12, height: 12, tintColor: "#ffffff" }}
                  />
                  <Text style={{ fontSize: 12, fontWeight: 600, color: "#ffffff" }}>{followedRaw() ? "已关注" : "已屏蔽"}</Text>
                </View>
              </If>

              <Button
                accessibilityLabel="member-detail-close"
                onPress={props.onClose}
                class={`items-center justify-center ${MOTION_SURFACE}`}
                style={{
                  position: "absolute",
                  right: 12,
                  top: 12,
                  width: 28,
                  height: 28,
                  borderRadius: 10,
                  backgroundColor: "rgba(17,18,20,0.56)",
                }}
                hoverStyle={{ backgroundColor: "#f56c6c" }}
              >
                <Image src={UI_ICONS.close} style={{ width: 15, height: 15, tintColor: "#ffffff" }} />
              </Button>

              <If when={photoCount() > 1}>
                <Button
                  accessibilityLabel="member-photo-prev"
                  onPress={() => stepPhoto(-1)}
                  class="items-center justify-center rounded-full"
                  style={{
                    position: "absolute",
                    left: 8,
                    top: arrowTop(),
                    width: 30,
                    height: 30,
                    backgroundColor: "rgba(15,17,26,0.42)",
                  }}
                  hoverStyle={{ backgroundColor: "rgba(116,103,199,0.88)" }}
                >
                  <Image src={UI_ICONS.arrowLeft} style={{ width: 15, height: 15, tintColor: "#ffffff" }} />
                </Button>
                <Button
                  accessibilityLabel="member-photo-next"
                  onPress={() => stepPhoto(1)}
                  class="items-center justify-center rounded-full"
                  style={{
                    position: "absolute",
                    right: 8,
                    top: arrowTop(),
                    width: 30,
                    height: 30,
                    backgroundColor: "rgba(15,17,26,0.42)",
                  }}
                  hoverStyle={{ backgroundColor: "rgba(116,103,199,0.88)" }}
                >
                  <Image src={UI_ICONS.arrowRight} style={{ width: 15, height: 15, tintColor: "#ffffff" }} />
                </Button>
              </If>

              <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingLeft: 16, paddingRight: 16, paddingTop: 14, paddingBottom: 12 }}>
                <Text style={{ fontSize: 20, fontWeight: 600, lineHeight: 26, color: "#ffffff" }}>{member()?.name || "—"}</Text>
                <View class="flex-row items-center flex-wrap" style={{ marginTop: 8, gap: 6 }}>
                  <If when={(member()?.team || "") !== ""}>
                    <View
                      style={{
                        paddingLeft: 8,
                        paddingRight: 8,
                        paddingTop: 1,
                        paddingBottom: 1,
                        borderRadius: 999,
                        backgroundImage: `linear-gradient(135deg, ${mixWhite(accent(), 0.74)}, ${accent()})`,
                        boxShadow: [{ x: 0, y: 2, blur: 6, spread: -2, color: alphaHex(accent(), 0.5) }],
                      }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: 500, lineHeight: 16.5, color: "#ffffff" }}>{shortTeam(member()?.team || "")}</Text>
                    </View>
                  </If>
                  <View
                    class="items-center justify-center"
                    style={{
                      height: 24,
                      paddingLeft: 10,
                      paddingRight: 10,
                      borderRadius: 6,
                      backgroundColor: statusMeta().background,
                      borderWidth: 1,
                      borderColor: statusMeta().border,
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: 500, color: statusMeta().color }}>{statusMeta().label}</Text>
                  </View>
                  <If when={isBirthdayToday()}>
                    <View
                      class="flex-row items-center"
                      style={{
                        height: 24,
                        paddingLeft: 10,
                        paddingRight: 10,
                        gap: 4,
                        borderRadius: 999,
                        backgroundImage: "linear-gradient(145deg, #fef08a, #f59e0b)",
                        boxShadow: [{ x: 0, y: 3, blur: 10, spread: -3, color: "rgba(245,158,11,0.68)" }],
                      }}
                    >
                      <Image src={UI_ICONS.cake} style={{ width: 12, height: 12, tintColor: "#3d2c00" }} />
                      <Text style={{ fontSize: 12, fontWeight: 600, color: "#3d2c00" }}>今天生日</Text>
                    </View>
                  </If>
                </View>
                <Text style={{ marginTop: 8, fontSize: 12, color: "rgba(255,255,255,0.78)" }}>{subLine()}</Text>

                <If when={photoCount() > 1}>
                  <View class="flex-row items-center" style={{ marginTop: 10, gap: 5 }}>
                    {Array.from({ length: photoCount() }).map((_, index) => (
                      <Button
                        accessibilityLabel={`member-photo-thumb-${index}`}
                        onPress={() => {
                          const state = currentPhotoState();
                          photoState.set({ ...state, index });
                        }}
                        style={{
                          width: 30,
                          height: 30,
                          padding: 0,
                          overflow: "hidden",
                          borderRadius: 6,
                          backgroundColor: "rgba(255,255,255,0.2)",
                          opacity: index === activePhotoIndex() ? 1 : 0.6,
                          boxShadow: index === activePhotoIndex() ? [{ x: 0, y: 0, blur: 0, spread: 2, color: "#ffffff" }] : undefined,
                        }}
                        hoverStyle={{ opacity: 0.9 }}
                      >
                        <Image
                          src={photos()[index]}
                          style={{ width: "100%", height: "100%", objectFit: "cover" }}
                          onError={() => markPhotoFailed(photos()[index])}
                        />
                      </Button>
                    ))}
                    <Text style={{ marginLeft: 3, fontSize: 11, color: "rgba(255,255,255,0.75)" }}>
                      {`${activePhotoIndex() + 1} / ${photoCount()}`}
                    </Text>
                  </View>
                </If>
              </View>
            </If>
          </View>

          {/* Right: scrollable statistics, profile, tags, quote and experience */}
          <Scroll
            style={{ flex: 1, minWidth: 0 }}
            contentStyle={{ paddingLeft: 20, paddingRight: 20, paddingTop: 18, paddingBottom: 20, gap: 16 }}
            testID="member-detail-info"
          >
            <If when={statItems().length > 0}>
              <View class="flex-row flex-wrap" style={{ gap: 8 }}>
                {statItems().map((item) => (
                  <View
                    style={{
                      flexGrow: 1,
                      flexBasis: 88,
                      minWidth: 88,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 8,
                      paddingBottom: 8,
                      borderRadius: 14,
                      backgroundColor:
                        item.tone === "gold"
                          ? mixWhite("#e5a00d", 0.14)
                          : item.tone === "rank"
                            ? alphaHex(accent(), 0.08)
                            : "#f4f3f8",
                      borderWidth: item.tone === "gold" ? 1 : 0,
                      borderColor: item.tone === "gold" ? alphaHex("#e5a00d", 0.42) : "transparent",
                    }}
                  >
                    <Text style={{ fontSize: 11, color: "#68617c" }}>{item.label}</Text>
                    <View class="flex-row items-center" style={{ marginTop: 2, gap: 4 }}>
                      <If when={item.tone === "rank"}>
                        <Image src={UI_ICONS.crown} style={{ width: 14, height: 14, tintColor: accent() }} />
                      </If>
                      <Text
                        style={{
                          fontSize: 15,
                          fontWeight: 600,
                          color: item.tone === "gold" ? "#7a5208" : item.tone === "rank" ? mixBlack(accent(), 0.55) : "#1f1b2e",
                        }}
                      >
                        {item.value}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            </If>

            <If when={weiboUrl() !== ""}>
              <Button
                testID="member-weibo-link"
                accessibilityLabel={`微博 ${weiboLabel()}`}
                onPress={() => {
                  const url = weiboUrl();
                  if (url) void openUrl(url).catch(() => {});
                }}
                class={`flex-row items-center ${MOTION_SURFACE}`}
                hoverStyle={{ opacity: 0.78 }}
                style={{ alignSelf: "flex-start", gap: 4, paddingLeft: 0, paddingRight: 0, paddingTop: 0, paddingBottom: 0, backgroundColor: "transparent" }}
              >
                <Text style={{ fontSize: 13, color: "#7467c7" }}>{weiboLabel()}</Text>
                <Image src={UI_ICONS.link} style={{ width: 13, height: 13, tintColor: "#7467c7" }} />
              </Button>
            </If>

            <If when={profileItems().length > 0}>
              <View>
                <View class="flex-row items-center" style={{ gap: 8, marginBottom: 10 }}>
                  <View style={{ width: 3, height: 14, borderRadius: 999, backgroundImage: `linear-gradient(180deg, ${mixWhite(accent(), 0.7)}, ${accent()})` }} />
                  <Text style={{ fontSize: 14, fontWeight: 600, color: "#1f1b2e" }}>基础资料</Text>
                </View>
                <View
                  class="flex-row flex-wrap"
                  style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12, borderRadius: 14, backgroundColor: "#f4f3f8", columnGap: 12, rowGap: 10 }}
                >
                  {profileItems().map((item) => (
                    <View style={{ width: "47%", minWidth: 120 }}>
                      <Text style={{ fontSize: 11, color: "#68617c" }}>{item.label}</Text>
                      <Text style={{ marginTop: 2, fontSize: 13, fontWeight: 600, color: "#1f1b2e" }}>{item.value}</Text>
                    </View>
                  ))}
                </View>
              </View>
            </If>

            <If when={specialtyTags().length > 0 || hobbyTags().length > 0}>
              <View>
                <View class="flex-row items-center" style={{ gap: 8, marginBottom: 10 }}>
                  <View style={{ width: 3, height: 14, borderRadius: 999, backgroundImage: `linear-gradient(180deg, ${mixWhite(accent(), 0.7)}, ${accent()})` }} />
                  <Text style={{ fontSize: 14, fontWeight: 600, color: "#1f1b2e" }}>特长 · 爱好</Text>
                </View>
                <If when={specialtyTags().length > 0}>
                  <View class="flex-row items-start" style={{ gap: 10 }}>
                    <Text style={{ flexShrink: 0, marginTop: 3, fontSize: 12, color: "#68617c" }}>特长</Text>
                    <View class="flex-row flex-wrap flex-1" style={{ gap: 6 }}>
                      {specialtyTags().map((tag) => (
                        <View
                          style={{
                            paddingLeft: 10,
                            paddingRight: 10,
                            paddingTop: 3,
                            paddingBottom: 3,
                            borderRadius: 999,
                            backgroundColor: alphaHex(accent(), 0.11),
                            borderWidth: 1,
                            borderColor: alphaHex(accent(), 0.24),
                          }}
                        >
                          <Text style={{ fontSize: 12, lineHeight: 19.2, color: mixBlack(accent(), 0.68) }}>{tag}</Text>
                        </View>
                      ))}
                    </View>
                  </View>
                </If>
                <If when={hobbyTags().length > 0}>
                  <View class="flex-row items-start" style={{ gap: 10, marginTop: specialtyTags().length > 0 ? 10 : 0 }}>
                    <Text style={{ flexShrink: 0, marginTop: 3, fontSize: 12, color: "#68617c" }}>爱好</Text>
                    <View class="flex-row flex-wrap flex-1" style={{ gap: 6 }}>
                      {hobbyTags().map((tag) => (
                        <View
                          style={{
                            paddingLeft: 10,
                            paddingRight: 10,
                            paddingTop: 3,
                            paddingBottom: 3,
                            borderRadius: 999,
                            backgroundColor: alphaHex(accent(), 0.11),
                            borderWidth: 1,
                            borderColor: alphaHex(accent(), 0.24),
                          }}
                        >
                          <Text style={{ fontSize: 12, lineHeight: 19.2, color: mixBlack(accent(), 0.68) }}>{tag}</Text>
                        </View>
                      ))}
                    </View>
                  </View>
                </If>
              </View>
            </If>

            <If when={(member()?.catchPhrase || "").trim() !== ""}>
              <View
                style={{
                  paddingLeft: 14,
                  paddingRight: 14,
                  paddingTop: 10,
                  paddingBottom: 10,
                  borderLeftWidth: 3,
                  borderLeftColor: accent(),
                  borderTopRightRadius: 14,
                  borderBottomRightRadius: 14,
                  backgroundColor: alphaHex(accent(), 0.08),
                }}
              >
                <Text style={{ fontSize: 14, lineHeight: 24, color: "#1f1b2e" }}>{member()?.catchPhrase || ""}</Text>
              </View>
            </If>

            <If when={experienceLines().length > 0}>
              <View>
                <View class="flex-row items-center" style={{ gap: 8, marginBottom: 10 }}>
                  <View style={{ width: 3, height: 14, borderRadius: 999, backgroundImage: `linear-gradient(180deg, ${mixWhite(accent(), 0.7)}, ${accent()})` }} />
                  <Text style={{ fontSize: 14, fontWeight: 600, color: "#1f1b2e" }}>经历</Text>
                </View>
                <View style={{ position: "relative", paddingLeft: 18, paddingTop: 2, paddingBottom: 2 }}>
                  <View
                    style={{
                      position: "absolute",
                      left: 4,
                      top: 10,
                      bottom: 10,
                      width: 1,
                      backgroundImage: `linear-gradient(0deg, ${accent()}, ${alphaHex(accent(), 0.12)})`,
                    }}
                  />
                  {experienceLines().map((line, index) => (
                    <View style={{ position: "relative", marginTop: index === 0 ? 0 : 8 }}>
                      <View
                        style={{
                          position: "absolute",
                          left: -18,
                          top: 8,
                          width: 9,
                          height: 9,
                          borderRadius: 999,
                          backgroundColor: index === experienceLines().length - 1 ? accent() : "#ffffff",
                          borderWidth: index === experienceLines().length - 1 ? 0 : 2,
                          borderColor: alphaHex(accent(), 0.45),
                          boxShadow: index === experienceLines().length - 1 ? [{ x: 0, y: 0, blur: 0, spread: 3, color: alphaHex(accent(), 0.18) }] : undefined,
                        }}
                      />
                      <Text style={{ fontSize: 13, lineHeight: 22.1, color: "#433d57" }}>{line}</Text>
                    </View>
                  ))}
                </View>
              </View>
            </If>
          </Scroll>
        </View>

        {/* Bottom action bar */}
        <View
          class="flex-row items-center gap-2"
          style={{
            height: 54,
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 10,
            paddingBottom: 10,
            backgroundColor: "rgba(255,255,255,0.88)",
            borderTopWidth: 1,
            borderTopColor: "#ece9f5",
          }}
        >
          <If when={props.onOpenRoom !== undefined && hasRoom()}>
            <Button
              accessibilityLabel="member-open-room"
              onPress={() => {
                props.onOpenRoom?.();
                props.onClose();
              }}
              disabled={!member()?.userId}
              class="flex-row items-center justify-center gap-1.5 rounded-full"
              style={{
                minWidth: 126,
                height: 34,
                paddingLeft: 14,
                paddingRight: 14,
                backgroundImage: "linear-gradient(135deg, #8e84d8, #6f62c2)",
                boxShadow: [{ x: 0, y: 3, blur: 10, spread: -4, color: "rgba(116,103,199,0.3)" }],
              }}
              hoverStyle={{ opacity: 0.94 }}
            >
              <Image src={UI_ICONS.dockRoom} style={{ width: 13, height: 13, tintColor: "#ffffff" }} />
              <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>看 TA 的房间</Text>
            </Button>
          </If>

          <If when={props.onOpenPlaybacks !== undefined}>
            <Button
              accessibilityLabel="member-open-playbacks"
              onPress={() => {
                props.onOpenPlaybacks?.(member()?.userId);
                props.onClose();
              }}
              disabled={!member()?.userId}
              class="flex-row items-center justify-center gap-1.5 rounded-full"
              style={{
                minWidth: 140,
                height: 34,
                paddingLeft: 14,
                paddingRight: 14,
                backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)",
                boxShadow: [{ x: 0, y: 3, blur: 10, spread: -4, color: "rgba(116,103,199,0.3)" }],
              }}
              hoverStyle={{ opacity: 0.94 }}
            >
              <Image src={UI_ICONS.dockFilm} style={{ width: 13, height: 13, tintColor: "#ffffff" }} />
              <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>看 TA 的回放</Text>
            </Button>
          </If>

          <Button
            accessibilityLabel="member-toggle-follow"
            onPress={props.onToggleFollow}
            disabled={!member()?.userId || props.followState() === "同步中"}
            class={`flex-row items-center justify-center gap-1 rounded-full ${MOTION_SURFACE}`}
            style={{
              height: 34,
              paddingLeft: 14,
              paddingRight: 14,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: props.followState() === "重试同步" ? alphaHex("#f56c6c", 0.42) : followActive() ? alphaHex("#e5a00d", 0.45) : "#ece9f5",
              backgroundColor: props.followState() === "重试同步" ? alphaHex("#f56c6c", 0.08) : followActive() ? mixWhite("#e5a00d", 0.16) : "#f4f3f8",
            }}
            hoverStyle={{ backgroundColor: props.followState() === "重试同步" ? alphaHex("#f56c6c", 0.14) : followActive() ? mixWhite("#e5a00d", 0.24) : "#eeecf5" }}
          >
            <Image
              src={followActive() ? UI_ICONS.starFilled : UI_ICONS.star}
              style={{ width: 13, height: 13, tintColor: props.followState() === "重试同步" ? "#be123c" : followActive() ? "#e5a00d" : "#606266" }}
            />
            <Text style={{ fontSize: 13, fontWeight: 600, color: props.followState() === "重试同步" ? "#be123c" : followActive() ? "#e5a00d" : "#606266" }}>
              {props.followState() || (followActive() ? "取消关注" : "关注")}
            </Text>
          </Button>

          <Button
            accessibilityLabel="member-toggle-block"
            onPress={props.onToggleBlock}
            disabled={!member()?.userId}
            class={`flex-row items-center justify-center gap-1 rounded-full ${MOTION_SURFACE}`}
            style={{
              height: 34,
              paddingLeft: 14,
              paddingRight: 14,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: blocked() ? alphaHex("#f56c6c", 0.42) : "#ece9f5",
              backgroundColor: blocked() ? mixWhite("#f56c6c", 0.12) : "#f4f3f8",
            }}
            hoverStyle={{ backgroundColor: blocked() ? mixWhite("#f56c6c", 0.2) : "#fef0ef" }}
          >
            <Image
              src={blocked() ? UI_ICONS.eye : UI_ICONS.eyeOff}
              style={{ width: 13, height: 13, tintColor: blocked() ? "#f56c6c" : "#606266" }}
            />
            <Text style={{ fontSize: 13, fontWeight: 600, color: blocked() ? "#f56c6c" : "#606266" }}>
              {blocked() ? "解除屏蔽" : "屏蔽"}
            </Text>
          </Button>

          <View class="flex-row items-center" style={{ marginLeft: "auto", gap: 3 }}>
            <If when={props.hasPrev() || props.hasNext()}>
              <Image src={UI_ICONS.arrowUp} style={{ width: 11, height: 11, tintColor: "#8e87a3" }} />
              <Image src={UI_ICONS.arrowDown} style={{ width: 11, height: 11, tintColor: "#8e87a3" }} />
              <Text style={{ fontSize: 12, color: "#8e87a3" }}>切换成员 ·</Text>
            </If>
            <Text style={{ fontSize: 12, color: "#8e87a3" }}>← → 切写真</Text>
            <If when={photoCount() > 1}>
              <Text style={{ fontSize: 12, color: "#8e87a3" }}>{` · 共 ${photoCount()} 张`}</Text>
            </If>
          </View>
        </View>

      </View>
      </View>
    </Dialog>
  );
}
