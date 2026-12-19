/** 翻牌提问的纯规则：价格档位、最低鸡腿、客户端校验与偏好持久化。 */
import { Storage } from "nsh";

/** 存储键（带版本后缀：存量格式不兼容时换键即可，不必写迁移）。 */
export const FANPAI_PREF_STORAGE_KEY = "fanpai:question-pref:v1";

/** Android 输入框硬上限。 */
export const FANPAI_MAX_LENGTH = 200;

export const FANPAI_ANSWER_TYPES = [
  { value: 1, label: "文字" },
  { value: 2, label: "语音" },
  { value: 3, label: "视频" },
] as const;

export const FANPAI_VISIBILITIES = [
  { value: 1, label: "公开" },
  { value: 2, label: "私密" },
  { value: 3, label: "匿名" },
] as const;

/** 与 FanpaiComposer 的两组单选项同序：回答形式 1 文字 / 2 语音 / 3 视频。 */
export const FANPAI_ANSWER_TYPE_VALUES = [1, 2, 3] as const;

/** 公开范围 1 公开 / 2 私密 / 3 匿名。 */
export const FANPAI_VISIBILITY_VALUES = [1, 2, 3] as const;

export interface FanpaiPreference {
  answerType: number;
  type: number;
}

export interface FanpaiCostLike {
  answerType: number;
  baseCost: number;
  normalCost: number;
  privateCost: number;
  anonymityCost: number;
  status: number;
}

export interface FanpaiQuestionInputLike {
  content: string;
  answerType: number;
  type: number;
  cost: number;
}

function isKnownValue(value: unknown, allowed: readonly number[]): boolean {
  // 存量可能是字符串、null 或对象：一律过 Number() 再认，非整数与表外值都算脏
  const parsed = Number(value);
  return Number.isInteger(parsed) && allowed.includes(parsed);
}

/**
 * 解析存量偏好。两个字段各自校验：回答形式脏了不该连带清掉公开范围。
 * 任何解析失败都回空对象，由调用方回落到默认档。
 */
export function parseFanpaiPreference(raw: string | null | undefined): Partial<FanpaiPreference> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const result: Partial<FanpaiPreference> = {};
  if (isKnownValue(record.answerType, FANPAI_ANSWER_TYPE_VALUES)) {
    result.answerType = Number(record.answerType);
  }
  if (isKnownValue(record.type, FANPAI_VISIBILITY_VALUES)) {
    result.type = Number(record.type);
  }
  return result;
}

export function serializeFanpaiPreference(preference: FanpaiPreference): string {
  return JSON.stringify({ answerType: preference.answerType, type: preference.type });
}

/** 读取上次提交成功的偏好；存储不可用 / 脏数据时回空对象。 */
export async function loadFanpaiPreference(): Promise<Partial<FanpaiPreference>> {
  try {
    return parseFanpaiPreference(await Storage.getItem(FANPAI_PREF_STORAGE_KEY));
  } catch {
    return {};
  }
}

/** 只记两个字段，不把界面状态一起写进去；写失败（配额 / 隐私模式）静默忽略。 */
export async function saveFanpaiPreference(preference: FanpaiPreference): Promise<void> {
  try {
    await Storage.setItem(FANPAI_PREF_STORAGE_KEY, serializeFanpaiPreference(preference));
  } catch {
    // 忽略存储异常
  }
}

/** 价格表开放的 answerType 才显示（各成员开放的档不同）。 */
export function fanpaiAvailableAnswers(
  costs: readonly FanpaiCostLike[],
): { value: number; label: string }[] {
  return FANPAI_ANSWER_TYPES.filter((option) =>
    costs.some((item) => item.answerType === option.value),
  ).map((option) => ({ value: option.value, label: option.label }));
}

/** 最低价：公开 normalCost / 私密 privateCost / 匿名 anonymityCost，按 answerType 取档。 */
export function fanpaiMinimum(
  costs: readonly FanpaiCostLike[],
  answerType: number,
  type: number,
): number {
  const price = costs.find((item) => item.answerType === answerType);
  if (!price) return 0;
  if (type === 1) return price.normalCost;
  if (type === 3) return price.anonymityCost;
  return price.privateCost;
}

/**
 * 打开面板后的默认档位：上次提交成功的偏好先顶上；记住的回答形式只在本次价格表
 * 开放它时才用，公开范围直接沿用偏好（表外脏值已在解析时丢掉）。
 */
export function fanpaiInitialChoice(
  costs: readonly FanpaiCostLike[],
  preference: Partial<FanpaiPreference>,
): { answerType: number; type: number; cost: number } {
  const available = fanpaiAvailableAnswers(costs);
  const remembered = available.find((option) => option.value === preference.answerType);
  const answerType = remembered?.value ?? available[0]?.value ?? 1;
  const type = preference.type ?? 1;
  const cost = fanpaiMinimum(costs, answerType, type);
  return { answerType, type, cost };
}

/**
 * 客户端即时校验（文案与 Rust `pocket_fanpai::submit` 一字不差）：
 * 内容空 → 超 200 字 → 鸡腿为 0 → 低于最低价。
 */
export function fanpaiClientError(
  input: FanpaiQuestionInputLike,
  minimum: number,
): string | null {
  if (!input.content.trim()) return "内容不能为空";
  if (input.content.length > FANPAI_MAX_LENGTH) return "不能超过200字";
  if (!input.cost) return "请输入鸡腿";
  if (minimum > input.cost) return `低于设定鸡腿数（最低 ${minimum}）`;
  return null;
}

/** 提交前确认弹窗正文。 */
export function fanpaiConfirmMessage(input: {
  memberName: string;
  content: string;
  answerType: number;
  type: number;
  cost: number;
}): string {
  const answerLabel =
    FANPAI_ANSWER_TYPES.find((option) => option.value === input.answerType)?.label ?? "";
  const visibilityLabel =
    FANPAI_VISIBILITIES.find((option) => option.value === input.type)?.label ?? "";
  return `以${visibilityLabel}方式向${input.memberName || "该成员"}提问需要 ${input.cost} 个鸡腿，回答形式为${answerLabel}。`;
}

/**
 * 翻牌弹窗高度：NSH 的版式在只给 maxHeight 时，flex-1 的滚动区会按 0 高计算并把正文裁掉；
 * 表单态给到接近内容高度（上限 560），阻断 / 加载 / 错误态按提示高度（288）收纳。
 */
export function fanpaiDialogHeight(viewportHeight: number, showForm: boolean): number {
  const maxHeight = Math.max(320, viewportHeight - 80);
  return showForm ? Math.min(maxHeight, 560) : Math.min(maxHeight, 288);
}
