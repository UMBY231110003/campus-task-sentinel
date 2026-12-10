/**
 * MCP Server (stdio) untuk melihat data live E-Learning & SIA UMBY.
 * Semua log internal dialihkan ke stderr agar stdout tetap bersih untuk JSON-RPC.
 */
const path = require('path');

console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);
console.warn = (...args) => console.error(...args);
console.debug = (...args) => console.error(...args);

const PROJECT_ROOT = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(PROJECT_ROOT, '.env'), quiet: true });

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');

const { loginPortal, scrapeElearning } = require('./portal');
const { analyzeAssignments } = require('./analyzer');
const { scrapeSiaJadwal, scrapeSiaRiwayatStudi, scrapeSiaProfil } = require('./sia');

function resolveFromRoot(p, fallbackRel) {
  const raw = String(p || fallbackRel || '').trim();
  if (!raw) return '';
  return path.isAbsolute(raw) ? raw : path.resolve(PROJECT_ROOT, raw);
}

function getRuntimeEnv() {
  return {
    ...process.env,
    AUTH_STATE_PATH: resolveFromRoot(process.env.AUTH_STATE_PATH, './credentials/auth-state.json'),
    GOOGLE_CREDENTIALS_PATH: resolveFromRoot(
      process.env.GOOGLE_CREDENTIALS_PATH,
      './credentials/google-credentials.json'
    ),
    GMAIL_TOKEN_PATH: resolveFromRoot(process.env.GMAIL_TOKEN_PATH, './credentials/gmail-token.json'),
  };
}

function assertLoginEnv(env) {
  const missing = ['PORTAL_URL', 'PORTAL_USERNAME', 'PORTAL_PASSWORD'].filter((k) => !env[k]);
  if (missing.length) {
    throw new Error(`Env belum lengkap di .env: ${missing.join(', ')}`);
  }
}

async function withPortalSession(fn) {
  const env = getRuntimeEnv();
  assertLoginEnv(env);
  const session = await loginPortal(env);
  try {
    return await fn({ ...session, env });
  } finally {
    await session.browser.close().catch(() => {});
  }
}

function okJson(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

function errResult(err) {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }],
  };
}

function groupCourseItems(tasks) {
  const byCourse = {};
  for (const t of tasks) {
    if (!byCourse[t.matkul]) {
      byCourse[t.matkul] = {
        matkul: t.matkul,
        tugas: [],
        kuis: [],
        materi: [],
        pengumuman: [],
        section: [],
      };
    }
    const bucket = byCourse[t.matkul];
    if (t.tipe === 'tugas') bucket.tugas.push(t);
    else if (t.tipe === 'kuis') bucket.kuis.push(t);
    else if (t.tipe === 'file' || t.tipe === 'link' || t.tipe === 'halaman') bucket.materi.push(t);
    else if (t.tipe === 'forum' || t.tipe === 'label') bucket.pengumuman.push(t);
    else if (t.tipe === 'section') bucket.section.push(t.judul_tugas);
  }
  return Object.values(byCourse);
}

const server = new McpServer({
  name: 'umby-campus',
  version: '1.0.0',
});

server.tool(
  'elearning_overview',
  'Ambil ringkasan live E-Learning UMBY (daftar mata kuliah, timeline, kalender upcoming, dan opsional seluruh item tugas/materi).',
  {
    include_courses: z
      .boolean()
      .optional()
      .describe('Jika true, scrape isi tiap mata kuliah (lebih lambat). Default false (dashboard + kalender).'),
    max_courses: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe('Batas maksimal mata kuliah saat include_courses=true.'),
  },
  async ({ include_courses = false, max_courses }) => {
    try {
      const data = await withPortalSession(async ({ page, context, env }) => {
        const scraped = await scrapeElearning(page, env, context, {
          includeCourses: include_courses,
          includeAssignDetails: include_courses,
          maxCourses: max_courses,
        });
        const items = include_courses ? analyzeAssignments(env, scraped.text) : [];
        return {
          source: 'E-Learning UMBY (live)',
          fetched_at: new Date().toISOString(),
          url: scraped.url,
          title: scraped.title,
          courses: scraped.courses,
          dashboard_text: scraped.dashboardText,
          calendar_upcoming: scraped.calendarText,
          ...(include_courses
            ? {
                items_by_course: groupCourseItems(items),
                forum_discussions: scraped.forumDiscussions,
              }
            : {}),
        };
      });
      return okJson(data);
    } catch (err) {
      return errResult(err);
    }
  }
);

server.tool(
  'elearning_course_detail',
  'Ambil detail live isi mata kuliah tertentu di E-Learning UMBY (tugas + deadline, kuis, materi/file, link, pengumuman).',
  {
    course: z
      .string()
      .min(1)
      .describe('Kata kunci nama mata kuliah (misal: "Deep Learning", "Logika Fuzzy", "Citra").'),
    include_assign_dates: z
      .boolean()
      .optional()
      .describe('Ambil tanggal opened/due detail dari halaman tugas. Default true.'),
  },
  async ({ course, include_assign_dates = true }) => {
    try {
      const data = await withPortalSession(async ({ page, context, env }) => {
        const scraped = await scrapeElearning(page, env, context, {
          includeCourses: true,
          includeAssignDetails: include_assign_dates,
          courseQuery: course,
        });
        const items = analyzeAssignments(env, scraped.text);
        const grouped = groupCourseItems(items);
        return {
          source: 'E-Learning UMBY (live)',
          fetched_at: new Date().toISOString(),
          query: course,
          matched_courses: scraped.courses.filter((c) =>
            String(c.title || '').toLowerCase().includes(course.toLowerCase())
          ),
          available_courses: grouped.length ? undefined : scraped.courses,
          details: grouped,
          forum_discussions: scraped.forumDiscussions,
        };
      });
      return okJson(data);
    } catch (err) {
      return errResult(err);
    }
  }
);

server.tool(
  'elearning_pengumuman',
  'Ambil pengumuman live dari E-Learning UMBY (topik forum pengumuman, label/info pengumuman per mata kuliah, dan agenda terdekat).',
  {
    course: z
      .string()
      .optional()
      .describe('Filter nama mata kuliah opsional (misal: "Citra", "Fuzzy").'),
  },
  async ({ course }) => {
    try {
      const data = await withPortalSession(async ({ page, context, env }) => {
        const scraped = await scrapeElearning(page, env, context, {
          includeCourses: true,
          includeAssignDetails: false,
          includeQuizDetails: false,
          includeForums: true,
          courseQuery: course || '',
        });
        const items = analyzeAssignments(env, scraped.text);
        const announcements = items.filter(
          (t) =>
            t.tipe === 'forum' ||
            t.tipe === 'label' ||
            /pengumuman|announcement/i.test(`${t.judul_tugas} ${t.section}`)
        );
        return {
          source: 'E-Learning UMBY (live)',
          fetched_at: new Date().toISOString(),
          query: course || null,
          forum_discussions: scraped.forumDiscussions || [],
          course_announcements: announcements,
          calendar_upcoming: scraped.calendarText,
        };
      });
      return okJson(data);
    } catch (err) {
      return errResult(err);
    }
  }
);

server.tool(
  'sia_jadwal_kuliah',
  'Ambil jadwal perkuliahan live, presensi, SKS, dosen, ruang kelas, dan ringkasan akademik dari SIA UMBY.',
  {
    hari: z
      .string()
      .optional()
      .describe('Filter hari opsional, misal: "Senin", "Selasa", "Rabu", "Kamis", "Jumat".'),
  },
  async ({ hari }) => {
    try {
      const data = await withPortalSession(async ({ page, context, env }) => {
        return scrapeSiaJadwal(page, env, context, { hari });
      });
      return okJson(data);
    } catch (err) {
      return errResult(err);
    }
  }
);

server.tool(
  'sia_riwayat_studi',
  'Ambil riwayat hasil studi (IPS/IPK per semester) serta daftar mata kuliah, presensi, dan nilai per periode dari SIA UMBY.',
  {
    periode: z
      .string()
      .optional()
      .describe('Periode opsional, misal: "Genap 2025", "Gasal 2025", atau kode "20253". Default semester aktif.'),
  },
  async ({ periode }) => {
    try {
      const data = await withPortalSession(async ({ page, context, env }) => {
        return scrapeSiaRiwayatStudi(page, env, context, { periode });
      });
      return okJson(data);
    } catch (err) {
      return errResult(err);
    }
  }
);

server.tool(
  'sia_profil_mahasiswa',
  'Ambil biodata/profil mahasiswa live dari SIA UMBY.',
  {},
  async () => {
    try {
      const data = await withPortalSession(async ({ page, context, env }) => {
        return scrapeSiaProfil(page, env, context);
      });
      return okJson(data);
    } catch (err) {
      return errResult(err);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[mcp] umby-campus MCP server berjalan via stdio.');
}

main().catch((err) => {
  console.error('[mcp] Fatal error:', err);
  process.exit(1);
});
