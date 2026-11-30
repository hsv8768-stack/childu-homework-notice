
import { timingSafeEqual } from "node:crypto";

import {
  notionQuery,
  getStudentFromPage,
  isActiveStudent,
  todayKst
} from "../../_lib/notion";

import {
  getCheckRecords
} from "../../_lib/checkHistory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));

  return (
    left.length === right.length &&
    timingSafeEqual(left, right)
  );
}

function normalize(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function normalizeKey(value) {
  let result = String(value ?? "");

  try {
    result = decodeURIComponent(result);
  } catch {
    // 인코딩되지 않은 키도 처리합니다.
  }

  return result.toLowerCase().replace(/\s+/g, "");
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const date = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

function asObject(value) {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value)
  ) {
    return value;
  }

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);

      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        return parsed;
      }
    } catch {
      // 일반 날짜 문자열도 허용합니다.
    }

    return { checkedAt: value };
  }

  return {};
}

function flattenRecords(source) {
  if (!source) return [];

  if (Array.isArray(source)) {
    return source.map((value, index) => {
      const parsed = asObject(value);

      return {
        key: String(
          parsed.key ?? parsed.field ?? index
        ),
        ...parsed
      };
    });
  }

  if (typeof source !== "object") {
    return [];
  }

  if (
    source.records &&
    typeof source.records === "object"
  ) {
    return flattenRecords(source.records);
  }

  return Object.entries(source).map(
    ([key, value]) => ({
      key,
      ...asObject(value)
    })
  );
}

function isStudentRecord(
  record,
  student,
  uniqueName
) {
  const recordName = normalize(
    record.studentName ??
    record.name ??
    record.student ??
    ""
  );

  const recordLevel = normalize(
    record.level ??
    record.rawLevel ??
    record.className ??
    ""
  );

  const studentName = normalize(student.name);
  const studentLevel = normalize(student.level);

  if (recordName) {
    if (recordName !== studentName) {
      return false;
    }

    return recordLevel
      ? recordLevel === studentLevel
      : uniqueName;
  }

  const field = normalizeKey(record.key);

  if (
    field &&
    field.includes(studentName) &&
    field.includes(studentLevel)
  ) {
    return true;
  }

  return uniqueName && field === studentName;
}

function checkInfo(record) {
  if (!record || record.checked === false) {
    return {
      checked: false,
      checkedAt: null,
      homeworkDate: null
    };
  }

  return {
    checked: true,

    checkedAt:
      record.checkedAt ??
      record.createdAt ??
      record.timestamp ??
      record.at ??
      null,

    homeworkDate:
      record.homeworkDate ??
      record.noticeDate ??
      record.homework_date ??
      null
  };
}

export async function POST(request) {
  try {
    const body = await request
      .json()
      .catch(() => null);

    if (!body || typeof body !== "object") {
      return Response.json(
        {
          error: "요청 정보를 확인해 주세요."
        },
        { status: 400 }
      );
    }

    // 관리자 아이디와 비밀번호 확인
    const expectedName = process.env.ADMIN_NAME;
    const expectedPin = process.env.ADMIN_PIN;

    if (!expectedName || !expectedPin) {
      return Response.json(
        {
          error:
            "서버 관리자 로그인 설정을 확인해 주세요."
        },
        { status: 503 }
      );
    }

    if (
      !safeEqual(
        String(body.adminName ?? "").trim(),
        expectedName
      ) ||
      !safeEqual(
        String(body.adminPin ?? "").trim(),
        expectedPin
      )
    ) {
      return Response.json(
        {
          error:
            "관리자 아이디 또는 비밀번호가 올바르지 않습니다."
        },
        { status: 401 }
      );
    }

    // 노션 연결 확인
    if (
      !process.env.NOTION_TOKEN ||
      !process.env.NOTION_STUDENTS_DB_ID
    ) {
      return Response.json(
        {
          error:
            "노션 학생 목록 연결 설정을 확인해 주세요."
        },
        { status: 503 }
      );
    }

    // 날짜 설정
    const date = String(
      body.date || todayKst()
    ).trim();

    if (!validDate(date)) {
      return Response.json(
        {
          error: "조회 날짜가 올바르지 않습니다."
        },
        { status: 400 }
      );
    }

    // 노션 학생 목록과 학부모 확인 기록 조회
    const [pages, checkData] =
      await Promise.all([
        notionQuery(
          process.env.NOTION_STUDENTS_DB_ID
        ),
        getCheckRecords(date)
      ]);

    // 재원생 목록 생성
    const students = (
      Array.isArray(pages) ? pages : []
    )
      .map((page) => getStudentFromPage(page))
      .filter(
        (student) =>
          student.name &&
          student.level &&
          isActiveStudent(student.status)
      );

    // 동명이인 확인
    const nameCounts = new Map();

    for (const student of students) {
      const key = normalize(student.name);

      nameCounts.set(
        key,
        (nameCounts.get(key) || 0) + 1
      );
    }

    // 기존 저장 기록 정리
    const records = flattenRecords(checkData);

    const result = students.map((student) => {
      const uniqueName =
        nameCounts.get(
          normalize(student.name)
        ) === 1;

      const record = records.find((item) =>
        isStudentRecord(
          item,
          student,
          uniqueName
        )
      );

      return {
        name: student.name,
        level: student.level,
        grade: student.grade || "",
        ...checkInfo(record)
      };
    });

    // 반과 학생 이름순으로 정렬
    result.sort(
      (a, b) =>
        String(a.level).localeCompare(
          String(b.level),
          "ko"
        ) ||
        String(a.name).localeCompare(
          String(b.name),
          "ko"
        )
    );

    // 관리자 화면에 결과 전달
    return Response.json(
      {
        date,
        students: result
      },
      {
        headers: {
          "Cache-Control": "private, no-store"
        }
      }
    );
  } catch (error) {
    console.error(
      "Admin check API error:",
      error?.name || "Error"
    );

    return Response.json(
      {
        error:
          "관리자 확인 현황을 불러오지 못했습니다."
      },
      { status: 500 }
    );
  }
}
