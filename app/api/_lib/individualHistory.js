import { kv } from "@vercel/kv";
import { recentDates } from "./homeworkHistory";

// 조회 대상은 최근 7일. 8일 TTL은 7일째 기록을 조회하는 동안
// 이른 시각의 기록이 만료되지 않도록 둔 여유 시간입니다.
const HISTORY_DAYS = 7;
const TTL_SECONDS = 60 * 60 * 24 * 8;

function makeKey(studentPageId, date) {
  if (!studentPageId || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
    throw new Error("학생 ID 또는 기록 날짜가 올바르지 않습니다.");
  }
  return `childu:individual:v1:${encodeURIComponent(String(studentPageId))}:${date}`;
}

function cleanValue(value) {
  return String(value ?? "").trim().slice(0, 4000);
}

export function buildIndividualPayload(alert) {
  if (!alert) return null;
  return {
    word: cleanValue(alert.word),
    grammar: cleanValue(alert.grammar),
    retest: cleanValue(alert.retest),
    memo: cleanValue(alert.memo),
    individualNotice: cleanValue(alert.individualNotice),
    individualHomework: cleanValue(alert.individualHomework),
    homeworkStatus: cleanValue(alert.homeworkStatus),
    // 새 노션 Select 항목. 기존 기록에 없어도 빈 값으로 읽히므로 호환됩니다.
    homeworkCompletion: cleanValue(alert.homeworkCompletion),
    attendance: cleanValue(alert.attendance)
  };
}

export function hasIndividualContent(payload) {
  return Object.values(payload || {}).some(
    (value) => value && value !== "-"
  );
}

export async function saveIndividualSnapshot(studentPageId, date, alert) {
  const record = {
    date,
    alert: buildIndividualPayload(alert),
    savedAt: new Date().toISOString()
  };
  await kv.set(makeKey(studentPageId, date), record, { ex: TTL_SECONDS });
  return record;
}

export async function getIndividualHistory(studentPageId, targetDate) {
  const dates = recentDates(targetDate, HISTORY_DAYS);
  const records = await Promise.all(
    dates.map(async (date) => {
      const saved = await kv.get(makeKey(studentPageId, date));
      if (!saved?.alert) return null;
      return {
        date,
        alert: buildIndividualPayload(saved.alert),
        savedAt: saved.savedAt || null
      };
    })
  );
  return records.filter(Boolean);
}
