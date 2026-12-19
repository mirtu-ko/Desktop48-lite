import { Canvas, Image, Scroll, Text, View, signal, windowSize, type CanvasRenderingContext2D, type PressEvent } from "nsh";
import { Dialog } from "nsh/base";
import { Button } from "../../shared/ui/button";
import { MODAL_BACKDROP } from "../../shared/ui/chrome";
import { groupColor } from "../members/member-view";
import {
  ALL_ELECTIONS,
  electionHistoryChart,
  electionHistoryStats,
  formatElectionVotes,
  formatRankChange,
  latestHistoryGroup,
  memberHistory,
  rankBadgeColor,
  sectionTitleOf,
  type ElectionHistoryEntry,
  type ElectionMember,
  type RankChange,
} from "./elections-view";
import { UI_ICONS } from "../../shared/ui/icons";

const CHART_RATIO = 210 / 560;

function parseHex(hex: string): [number, number, number] {
  const raw = (hex || "#ef4444").replace("#", "");
  const full = raw.length === 3 ? raw.split("").map((char) => char + char).join("") : raw.padEnd(6, "0").slice(0, 6);
  return [
    Number.parseInt(full.slice(0, 2), 16) || 0,
    Number.parseInt(full.slice(2, 4), 16) || 0,
    Number.parseInt(full.slice(4, 6), 16) || 0,
  ];
}

function mixBlack(hex: string, weight: number): string {
  const [r, g, b] = parseHex(hex);
  return `rgb(${Math.round(r * weight)}, ${Math.round(g * weight)}, ${Math.round(b * weight)})`;
}

function chipColors(change: RankChange): { color: string; backgroundColor: string } {
  switch (change.kind) {
    case "up":
      return { color: "#2f7d4f", backgroundColor: "#e8f5ec" };
    case "down":
      return { color: "#b4453d", backgroundColor: "#fff0ef" };
    case "new":
      return { color: "#564aa6", backgroundColor: "#ece9f6" };
    case "return":
      return { color: "#b91c1c", backgroundColor: "#fde8e8" };
    default:
      return { color: "#68617c", backgroundColor: "#f1effb" };
  }
}

const CARD_MAX_WIDTH = 660;
const CARD_MAX_HEIGHT = 640;

/** 居中总选履历弹窗：名次走势 Canvas + 历届成绩，点行跳到对应届。 */
export function ElectionHistoryModal(props: {
  member: () => ElectionMember;
  currentYear: () => number;
  onClose: () => void;
  onSelectYear: (year: number) => void;
}) {
  const failedAvatarUrl = signal("");

  const cardWidth = () => Math.max(320, Math.min(CARD_MAX_WIDTH, Math.round(windowSize().width * 0.92)));
  const cardHeight = () => Math.max(380, Math.min(CARD_MAX_HEIGHT, Math.round(windowSize().height * 0.86)));
  const chartHeight = () => Math.max(120, Math.round((cardWidth() - 48) * CHART_RATIO));

  const handleOverlayPress = (event: PressEvent) => {
    const screen = windowSize();
    const width = cardWidth();
    const height = cardHeight();
    const left = (screen.width - width) / 2;
    const top = (screen.height - height) / 2;
    const x = event.pagePosition.x;
    const y = event.pagePosition.y;
    if (x < left || x > left + width || y < top || y > top + height) props.onClose();
  };

  const member = (): ElectionMember => props.member();
  const history = (): ElectionHistoryEntry[] => memberHistory(member().userId, ALL_ELECTIONS);
  const rankedEntries = () => history().filter((entry) => entry.rank || entry.newcomerRank).reverse();
  const mainEntries = () => history().filter((entry) => entry.rank);
  const stats = () => electionHistoryStats(history());
  const latestGroup = () => latestHistoryGroup(history(), member().group || "");
  const ring = () => groupColor(latestGroup()) || "#ef4444";
  const avatarUrl = () => {
    const sid = member().sid;
    return sid ? `https://www.snh48.com/images/member/zp_${sid}.jpg` : "";
  };
  const showAvatar = () => avatarUrl() !== "" && failedAvatarUrl() !== avatarUrl();

  const chartModel = () => electionHistoryChart(history(), props.currentYear());

  function drawChart(cx: CanvasRenderingContext2D, size: { width: number; height: number }) {
    const chart = chartModel();
    cx.clearRect(0, 0, size.width, size.height);
    cx.save();
    cx.scale(size.width / chart.width, size.height / chart.height);

    if (chart.currentX !== undefined) {
      cx.fillStyle = "rgba(239,68,68,0.08)";
      cx.beginPath();
      cx.roundRect(chart.currentX - 14, chart.top - 16, 28, chart.height - chart.top - chart.bottom + 30, 8);
      cx.fill();
    }

    cx.strokeStyle = "#e9e5f3";
    cx.lineWidth = 1;
    cx.setLineDash([3, 4]);
    cx.font = "10px sans-serif";
    cx.textAlign = "right";
    cx.textBaseline = "middle";
    for (const line of chart.gridLines) {
      cx.beginPath();
      cx.moveTo(chart.left, line.y);
      cx.lineTo(chart.width - chart.right, line.y);
      cx.stroke();
      cx.fillStyle = "#8e87a3";
      cx.fillText(String(line.rank), chart.left - 8, line.y);
    }
    cx.setLineDash([]);

    cx.textAlign = "center";
    cx.textBaseline = "alphabetic";
    for (const tick of chart.yearTicks) {
      cx.font = "600 10px sans-serif";
      cx.fillStyle = tick.current ? "#ef4444" : tick.ranked ? "#433d57" : "#b4aecb";
      cx.fillText(String(tick.year), tick.x, chart.height - 8);
    }

    cx.strokeStyle = "#ef4444";
    cx.lineWidth = 2.5;
    cx.lineCap = "round";
    cx.lineJoin = "round";
    for (const segment of chart.segments) {
      cx.beginPath();
      segment.points.forEach((point, index) => {
        if (index === 0) cx.moveTo(point.x, point.y);
        else cx.lineTo(point.x, point.y);
      });
      cx.stroke();
    }

    for (const point of chart.points) {
      cx.beginPath();
      cx.arc(point.x, point.y, point.current ? 6 : 4.5, 0, Math.PI * 2);
      cx.fillStyle = point.medal ?? "#ffffff";
      cx.fill();
      cx.strokeStyle = "#ef4444";
      cx.lineWidth = 2;
      cx.stroke();
      cx.font = point.current ? "600 12px sans-serif" : "600 10px sans-serif";
      cx.fillStyle = point.current ? "#ef4444" : "#1f1b2e";
      cx.textAlign = "center";
      cx.textBaseline = "alphabetic";
      cx.fillText(String(point.rank), point.x, point.y - 10);
    }
    cx.restore();
  }

  return (
    <Dialog
      open
      animation="fade"
      testID="election-history-dialog"
      accessibilityLabel="总选履历"
      closeOnEscape
      closeOnBackdropPress
      onCancel={props.onClose}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      style={{ flex: 1, width: "100%", height: "100%", alignItems: "center", justifyContent: "center", padding: 0, backgroundColor: "transparent" }}
      backdropStyle={MODAL_BACKDROP}
    >
      <View
        testID="election-history-overlay"
        onPress={handleOverlayPress}
        style={{ flex: 1, width: "100%", height: "100%", alignItems: "center", justifyContent: "center" }}
      >
        <View
          testID="election-history-panel"
          class="flex-col overflow-hidden"
          style={{
            width: cardWidth(),
            height: cardHeight(),
            position: "relative",
            borderRadius: 20,
            backgroundColor: "#ffffff",
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.92)",
            boxShadow: [{ x: 0, y: 24, blur: 70, spread: 0, color: "rgba(28,20,62,0.30)" }],
          }}
        >
          <Button
            accessibilityLabel="election-history-close"
            testID="election-history-close"
            onPress={props.onClose}
            class="items-center justify-center rounded-full"
            style={{
              position: "absolute",
              right: 16,
              top: 16,
              zIndex: 3,
              width: 30,
              height: 30,
              backgroundColor: "#f3f1fa",
              borderWidth: 1,
              borderColor: "rgba(116,103,199,0.12)",
            }}
          >
            <Image src={UI_ICONS.close} style={{ width: 12, height: 12, tintColor: "#433d57" }} />
          </Button>

          <View
            class="flex-row items-center"
            style={{
              flexShrink: 0,
              gap: 16,
              paddingLeft: 24,
              paddingRight: 56,
              paddingTop: 20,
              paddingBottom: 16,
              borderBottomWidth: 1,
              borderBottomColor: "#ece9f5",
              backgroundColor: "#fffaf9",
              backgroundImage: `linear-gradient(120deg, ${ring()}18, rgba(255,255,255,0) 68%)`,
            }}
          >
            <View
              class="items-center justify-center rounded-full"
              style={{
                width: 76,
                height: 76,
                flexShrink: 0,
                borderRadius: 38,
                padding: 3,
                backgroundColor: `${ring()}26`,
                borderWidth: 2,
                borderColor: ring(),
              }}
            >
              <View
                class="items-center justify-center rounded-full overflow-hidden"
                style={{
                  width: 66,
                  height: 66,
                  position: "relative",
                  borderRadius: 33,
                  backgroundImage: `linear-gradient(135deg, ${ring()}, #7467c7)`,
                }}
              >
                <Text style={{ fontSize: 27, fontWeight: 700, color: "#ffffff" }}>{Array.from(member().name)[0] || "?"}</Text>
                <If when={showAvatar()}>
                  <Image
                    src={avatarUrl()}
                    style={{ position: "absolute", left: 0, top: 0, width: "100%", height: "100%", borderRadius: 33, objectFit: "cover" }}
                    onError={() => failedAvatarUrl.set(avatarUrl())}
                  />
                </If>
              </View>
            </View>

            <View class="flex-col" style={{ flex: 1, minWidth: 0, gap: 7 }}>
              <View class="flex-row items-center flex-wrap" style={{ gap: 8 }}>
                <Text style={{ fontSize: 20, fontWeight: 600, color: "#1f1b2e", numberOfLines: 1 }}>{member().name}</Text>
                <If when={latestGroup() !== ""}>
                  <View class="rounded-full" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 1, paddingBottom: 1, backgroundColor: `${ring()}24` }}>
                    <Text style={{ fontSize: 11, fontWeight: 600, color: mixBlack(ring(), 0.5) }}>{latestGroup()}</Text>
                  </View>
                </If>
              </View>

              <View class="flex-row flex-wrap items-center" style={{ gap: 4 }}>
                <View class="flex-row items-center" style={{ gap: 4, marginRight: 10 }}>
                  <Text style={{ fontSize: 12, fontWeight: 600, color: "#1f1b2e" }}>{String(stats().count)}</Text>
                  <Text style={{ fontSize: 12, color: "#68617c" }}>届入选</Text>
                </View>
                <If when={stats().best !== undefined}>
                  <View class="flex-row items-center" style={{ gap: 4, marginRight: 10 }}>
                    <Text style={{ fontSize: 12, color: "#68617c" }}>最高</Text>
                    <Text style={{ fontSize: 12, fontWeight: 600, color: "#1f1b2e" }}>{`第 ${stats().best!.rank} 名`}</Text>
                    <Text style={{ fontSize: 10, color: "#8e87a3" }}>{String(stats().best!.year)}</Text>
                  </View>
                </If>
                <If when={stats().topVotes !== undefined}>
                  <View class="flex-row items-center" style={{ gap: 4, marginRight: 10 }}>
                    <Text style={{ fontSize: 12, color: "#68617c" }}>最高</Text>
                    <Text style={{ fontSize: 12, fontWeight: 600, color: "#1f1b2e" }}>{formatElectionVotes(stats().topVotes!.votes)}</Text>
                    <Text style={{ fontSize: 10, color: "#8e87a3" }}>{String(stats().topVotes!.year)}</Text>
                  </View>
                </If>
                <If when={stats().newcomerCount > 0}>
                  <View class="flex-row items-center" style={{ gap: 4 }}>
                    <Text style={{ fontSize: 12, color: "#68617c" }}>新人榜</Text>
                    <Text style={{ fontSize: 12, fontWeight: 600, color: "#1f1b2e" }}>{String(stats().newcomerCount)}</Text>
                    <Text style={{ fontSize: 12, color: "#68617c" }}>次</Text>
                  </View>
                </If>
              </View>
            </View>
          </View>

          <Scroll class="flex-1 min-h-0" testID="election-history-scroll">
            <View class="flex-col" style={{ paddingLeft: 24, paddingRight: 24, paddingTop: 14, paddingBottom: 20, gap: 16 }}>
              <If when={mainEntries().length > 0}>
                <View class="flex-col" style={{ gap: 8 }}>
                  <Text style={{ fontSize: 13, fontWeight: 600, color: "#433d57" }}>名次走势</Text>
                  <Canvas
                    testID="election-history-chart"
                    accessibilityLabel={`${member().name} 历届总选名次走势`}
                    draw={drawChart}
                    style={{ width: "100%", height: chartHeight() }}
                  />
                </View>
              </If>

              <View class="flex-col" style={{ gap: 4 }}>
                <Text style={{ fontSize: 13, fontWeight: 600, color: "#433d57", marginBottom: 4 }}>历届成绩</Text>
                <If when={rankedEntries().length === 0}>
                  <View class="items-center justify-center" style={{ paddingTop: 28, paddingBottom: 28 }}>
                    <Text style={{ fontSize: 13, color: "#8e87a3" }}>暂无总选履历记录</Text>
                  </View>
                </If>
                {rankedEntries().map((entry) => {
                  const current = entry.year === props.currentYear();
                  return (
                    <Button
                      accessibilityLabel={`election-history-row-${entry.year}`}
                      testID={`election-history-row-${entry.year}`}
                      onPress={() => props.onSelectYear(entry.year)}
                      class="flex-row items-center"
                      style={{
                        width: "100%",
                        gap: 12,
                        paddingLeft: 12,
                        paddingRight: 12,
                        paddingTop: 9,
                        paddingBottom: 9,
                        borderRadius: 14,
                        borderWidth: 1,
                        borderColor: current ? "rgba(239,68,68,0.30)" : "transparent",
                        backgroundColor: current ? "rgba(239,68,68,0.06)" : "transparent",
                      }}
                    >
                      <View class="flex-col" style={{ flex: 1.2, minWidth: 0 }}>
                        <Text style={{ fontSize: 14, fontWeight: 600, color: "#1f1b2e" }}>{String(entry.year)}</Text>
                        <Text style={{ fontSize: 11, color: "#68617c", numberOfLines: 1 }}>{`第 ${entry.ordinal} 届 · ${entry.theme}`}</Text>
                      </View>

                      <View class="flex-row items-center flex-wrap" style={{ flex: 1.5, minWidth: 0, gap: 5 }}>
                        <If when={entry.rank !== undefined}>
                          <Text style={{ fontSize: 14, fontWeight: 600, color: entry.rank! <= 3 ? rankBadgeColor(entry.rank!) : "#1f1b2e" }}>{`第 ${entry.rank} 名`}</Text>
                          <Text style={{ fontSize: 11, color: "#68617c" }}>{sectionTitleOf(entry.rank!)}</Text>
                          <If when={entry.change !== undefined}>
                            <View class="rounded-full" style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 1, paddingBottom: 1, backgroundColor: chipColors(entry.change!).backgroundColor }}>
                              <Text style={{ fontSize: 10, fontWeight: 600, color: chipColors(entry.change!).color }}>{formatRankChange(entry.change!)}</Text>
                            </View>
                          </If>
                        </If>
                        <If when={entry.rank === undefined}>
                          <Text style={{ fontSize: 11, color: "#8e87a3" }}>未入选总选</Text>
                        </If>
                        <If when={entry.newcomerRank !== undefined}>
                          <View class="rounded-full" style={{ paddingLeft: 5, paddingRight: 5, paddingTop: 1, paddingBottom: 1, backgroundColor: "#f1effb" }}>
                            <Text style={{ fontSize: 10, fontWeight: 500, color: "#564aa6" }}>{`新人榜 #${entry.newcomerRank}`}</Text>
                          </View>
                        </If>
                      </View>

                      <View style={{ width: 92, alignItems: "flex-end" }}>
                        <Text style={{ fontSize: 12, color: "#68617c", textAlign: "right" }}>{entry.votes ? formatElectionVotes(entry.votes) : ""}</Text>
                      </View>
                    </Button>
                  );
                })}
              </View>
            </View>
          </Scroll>
        </View>
      </View>
    </Dialog>
  );
}
