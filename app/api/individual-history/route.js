import { timingSafeEqual } from "node:crypto";

import {
  getAlertFromPage,
  getStudentFromPage,
  isActiveStudent,
  normalizeLevel,
  notionQuery,
  todayKst
} from "../_lib/notion";

import {
  buildIndividualPayload,
  getIndividualHistory,
  hasIndividualContent,
  saveIndividualSnapshot
} from "../_lib/individualHistory";

import { recentDates } from "../_lib/homeworkHistory";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function compact(value) {
  return String(value ?? "").replace(/\s/g, "").trim();
}

function equalPin(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && timingSafeEqual(left, right);
}

function nonblank(value) {
  const text = String(value ?? "").trim();
  return Boolean(text && text !== "-");
}

// 학부모가 인증한 학생의 KV 날짜 기록과 노션의 날짜별 원본을 합칩니다.
// 노션에 실제로 남아 있는 행만 읽으며 없는 출결/숙제 값을 만들어내지 않습니다.
export async function POST(request) {
  try {
    const body = await request.json().catch(() => null);
    const name = compact(body?.studentName);
    const pin = String(body?.pin ?? "").trim();

    if (!name || !/^\d{4}$/.test(pin)) {
      return Response.json(
        { error: "학생 이름과 확인번호를 확인해 주세요." },
        { status: 400 }
      );
    }

    if (!process.env.NOTION_STUDENTS_DB_ID) {
      return Response.json({ error: "학생 DB 설정을 확인해 주세요." }, { status: 503 });
    }

    const studentPages = await notionQuery(process.env.NOTION_STUDENTS_DB_ID);
    const matched = studentPages
      .map(page => ({ ...getStudentFromPage(page), pageId: page.id }))
      .filter(student =>
        student.pageId &&
        isActiveStudent(student.status) &&
        compact(student.name) === name &&
        equalPin(student.pin, pin)
      );

    // 동명이인·중복 데이터가 있으면 다른 학생의 기록을 반환하지 않습니다.
    if (matched.length !== 1) {
      return Response.json({ error: "학생 정보를 확인할 수 없습니다." }, { status: 401 });
    }

    const student = matched[0];
    const targetDate = todayKst();
    const allowedDates = new Set(recentDates(targetDate, 7));
    const saved = await getIndividualHistory(student.pageId, targetDate);
    const savedByDate = new Map(
      saved
        .filter(item => allowedDates.has(item.date))
        .map(item => [item.date, item])
    );

    let alertPages = [];
    let warning = "";
    if (process.env.NOTION_EXAM_ALERTS_DB_ID) {
      try {
        alertPages = await notionQuery(process.env.NOTION_EXAM_ALERTS_DB_ID);
      } catch (error) {
        console.error("Individual Notion history query failed:", error?.name || "Error");
        warning = "노션의 날짜별 개인 기록을 읽지 못했습니다. 저장된 기록만 보여드립니다.";
      }
    } else {
      warning = "개인 학습 알림 노션 DB 설정이 없습니다. 저장된 기록만 보여드립니다.";
    }

    const studentLevel = compact(normalizeLevel(student.level));
    const liveByDate = new Map();

    // 같은 날짜에 여러 개의 개인 알림 행이 있어도, 마지막 수정값으로 항목별 보완합니다.
    const candidateAlerts = alertPages
      .map(page => ({ ...getAlertFromPage(page), editedAt: page.last_edited_time || "" }))
      .filter(alert =>
        alert.public !== false &&
        allowedDates.has(String(alert.date ?? "").slice(0, 10)) &&
        compact(alert.studentName) === name &&
        compact(normalizeLevel(alert.level)) === studentLevel
      )
      .sort((a, b) => String(a.editedAt).localeCompare(String(b.editedAt)));

    for (const alert of candidateAlerts) {
      const date = String(alert.date).slice(0, 10);
      const payload = buildIndividualPayload(alert);
      if (!hasIndividualContent(payload)) continue;

      const old = liveByDate.get(date) || {};
      const merged = { ...old };
      for (const [key, value] of Object.entries(payload)) {
        if (nonblank(value)) merged[key] = value;
      }
      liveByDate.set(date, merged);
    }

    const combined = new Map(savedByDate);
    const needsSnapshot = [];
    for (const [date, live] of liveByDate.entries()) {
      const previous = savedByDate.get(date);
      const earlier = buildIndividualPayload(previous?.alert || {});
      const merged = { ...earlier };
      let changed = !previous;

      // 새 노션 내용이 입력되어 있으면 해당 필드만 반영하고, 빈칸은 기존 저장값을 유지합니다.
      for (const [key, value] of Object.entries(live)) {
        if (nonblank(value) && merged[key] !== value) {
          merged[key] = value;
          changed = true;
        }
      }

      combined.set(date, {
        date,
        alert: merged,
        savedAt: previous?.savedAt || null
      });

      // 이미 노션에 존재하는 과거 행을 최초 조회 시 KV에 보완 저장합니다.
      // 다만 이 동작은 매일 정해진 시간에 자동 실행되는 예약 저장을 대체하지 않습니다.
      if (changed) needsSnapshot.push({ date, alert: merged });
    }

    if (needsSnapshot.length) {
      const results = await Promise.allSettled(
        needsSnapshot.map(item =>
          saveIndividualSnapshot(student.pageId, item.date, item.alert)
        )
      );
      const failures = results.filter(result => result.status === "rejected").length;
      if (failures) {
        console.error("Individual history backfill failed:", failures);
        warning = warning || "기록은 표시되지만 일부 날짜의 재저장에 실패했습니다.";
      }
    }

    const history = [...combined.values()]
      .filter(item => hasIndividualContent(item.alert))
      .sort((a, b) => b.date.localeCompare(a.date));

    return Response.json(
      { history, ...(warning ? { warning } : {}) },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    console.error("Individual history failed:", error?.name || "Error");
    return Response.json(
      { error: "날짜별 개인 기록을 불러오지 못했습니다." },
      { status: 500 }
    );
  }
}
