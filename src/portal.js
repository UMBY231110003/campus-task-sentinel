/**
 * Login SSO kampus (UMBY) via Playwright + magic link / OTP dari Gmail.
 * Menyimpan sesi (cookies) agar run berikutnya tidak login ulang jika masih valid.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { fetchLoginChallenge } = require('./gmail');

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const OTP_INPUT_CANDIDATES = [
  'input[name="otp"]',
  'input[name="code"]',
  'input[name="token"]',
  'input[name="verification_code"]',
  'input[name="one_time_password"]',
  'input[id*="otp" i]',
  'input[id*="kode" i]',
  'input[placeholder*="OTP" i]',
  'input[placeholder*="kode" i]',
  'input[placeholder*="verifikasi" i]',
  'input[autocomplete="one-time-code"]',
];

function authStatePath(env) {
  return path.resolve(env.AUTH_STATE_PATH || './credentials/auth-state.json');
}

async function isLoggedIn(page, env) {
  const url = page.url();
  const body = ((await page.locator('body').innerText().catch(() => '')) || '').slice(0, 2000);

  const onLoginForm =
    (await page.locator('input[name="username"]').isVisible().catch(() => false)) &&
    (await page.locator('input[name="password"]').isVisible().catch(() => false));

  const waitingEmail =
    /\?user=/i.test(url) ||
    /melanjutkan login|Login Two Step|cek email|periksa email|check your email/i.test(body);

  if (onLoginForm || waitingEmail) return false;

  // Indikasi sudah masuk SSO / e-learning
  if (/\/home|elearning\.|\/my\/|dashboard/i.test(url)) return true;
  if (/E-Learning Portal|Course Overview|ALVIYAN|Mahasiswa/i.test(body)) return true;
  if (!onLoginForm && /sso\.mercubuana-yogya\.ac\.id/i.test(url) && !/\/login/i.test(url)) {
    return true;
  }
  return false;
}

async function saveAuthState(context, env) {
  const file = authStatePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await context.storageState({ path: file });
  console.log(`[portal] Sesi disimpan ke ${file}`);
}

async function findOtpInput(page, preferredSelector, timeoutMs = 15000) {
  const selectors = preferredSelector
    ? [preferredSelector, ...OTP_INPUT_CANDIDATES]
    : OTP_INPUT_CANDIDATES;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (page.isClosed()) return null;

    const stillLogin =
      (await page.locator('input[name="username"]').isVisible().catch(() => false)) &&
      (await page.locator('input[name="password"]').isVisible().catch(() => false));
    if (stillLogin) {
      await page.waitForTimeout(500).catch(() => {});
      continue;
    }

    for (const sel of selectors) {
      const loc = page.locator(sel).first();
      if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
        const name = (await loc.getAttribute('name').catch(() => '')) || '';
        if (/username|password|email|search/i.test(name)) continue;
        return { locator: loc, selector: sel };
      }
    }

    const numeric = page.locator(
      'input[inputmode="numeric"]:not([name="username"]):not([name="password"]), input[type="tel"]:not([name="username"])'
    );
    const count = await numeric.count();
    if (count === 1 && (await numeric.first().isVisible().catch(() => false))) {
      return { locator: numeric.first(), selector: 'input[inputmode=numeric]|tel' };
    }

    await page.waitForTimeout(500);
  }
  return null;
}

async function launchBrowser(env) {
  const headless = String(env.PLAYWRIGHT_HEADLESS ?? 'true') !== 'false';
  const channel = env.PLAYWRIGHT_CHANNEL || '';
  const launchOpts = { headless };
  if (channel) launchOpts.channel = channel;
  return chromium.launch(launchOpts);
}

/**
 * Coba pakai sesi tersimpan. Return session jika valid, selain itu tutup browser & return null.
 */
async function tryReuseSession(env) {
  const file = authStatePath(env);
  if (!fs.existsSync(file)) {
    console.log('[portal] Belum ada sesi tersimpan — login penuh diperlukan.');
    return null;
  }

  console.log(`[portal] Mencoba sesi tersimpan: ${file}`);
  const browser = await launchBrowser(env);
  try {
    const context = await browser.newContext({
      locale: 'id-ID',
      viewport: { width: 1400, height: 900 },
      userAgent: env.PLAYWRIGHT_USER_AGENT || DEFAULT_USER_AGENT,
      storageState: file,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(Number(env.PLAYWRIGHT_TIMEOUT || 60000));

    // Cek SSO home dulu
    const homeUrl = (() => {
      try {
        return new URL('/home', env.PORTAL_URL).href;
      } catch {
        return `${env.PORTAL_URL.replace(/\/$/, '')}/home`;
      }
    })();

    await page.goto(homeUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(300);

    if (await isLoggedIn(page, env)) {
      console.log(`[portal] Sesi masih valid → ${page.url()}`);
      // Perpanjang / refresh file sesi
      await saveAuthState(context, env);
      return { browser, context, page };
    }

    console.log('[portal] Sesi kedaluwarsa / tidak valid. Login ulang...');
    await browser.close();
    return null;
  } catch (err) {
    console.warn(`[portal] Gagal memakai sesi tersimpan: ${err.message}`);
    await browser.close().catch(() => {});
    return null;
  }
}

async function dismissAnnouncements(page) {
  try {
    await page.waitForTimeout(500);

    const closeBtn = page
      .locator(
        'button:has-text("Tutup"), button[\\@click*="newsShowOpen"], button[x-on\\:click*="newsShowOpen"], [x-show="newsShowOpen"] button'
      )
      .first();

    if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible().catch(() => false))) {
      console.log('[portal] Menutup popup pengumuman/berita SSO...');
      await closeBtn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(500);
    }

    await page
      .evaluate(() => {
        try {
          const elWithAlpine = document.querySelector('[x-data]');
          if (elWithAlpine && window.Alpine) {
            const data = window.Alpine.$data(elWithAlpine);
            if (data && 'newsShowOpen' in data) {
              data.newsShowOpen = false;
            }
          }
        } catch {}

        document
          .querySelectorAll('[x-show="newsShowOpen"], .loader-spinner, div[x-trap\\.inert\\.noscroll]')
          .forEach((el) => {
            el.style.display = 'none';
            el.setAttribute('aria-hidden', 'true');
          });

        document.querySelectorAll('div.fixed.inset-0, div.fixed.left-0.top-0').forEach((el) => {
          if (!el.querySelector('input[name="username"]')) {
            el.style.display = 'none';
            el.style.pointerEvents = 'none';
          }
        });

        document.querySelectorAll('[inert]').forEach((el) => {
          el.removeAttribute('inert');
        });
      })
      .catch(() => {});
  } catch (err) {
    console.warn(`[portal] Warning saat menutup pengumuman: ${err.message}`);
  }
}

async function performFullLogin(env) {
  const timeout = Number(env.PLAYWRIGHT_TIMEOUT || 60000);
  const browser = await launchBrowser(env);
  try {
    const context = await browser.newContext({
      locale: 'id-ID',
      viewport: { width: 1400, height: 900 },
      userAgent: env.PLAYWRIGHT_USER_AGENT || DEFAULT_USER_AGENT,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);

    console.log(`[portal] Membuka ${env.PORTAL_URL}`);
    await page.goto(env.PORTAL_URL, { waitUntil: 'domcontentloaded' });

    await dismissAnnouncements(page);

    const userSel = env.PORTAL_SELECTOR_USERNAME || 'input[name="username"]';
    const passSel = env.PORTAL_SELECTOR_PASSWORD || 'input[name="password"]';
    const submitSel = env.PORTAL_SELECTOR_SUBMIT || '#login-btn';

    await page.waitForSelector(userSel);
    await page.fill(userSel, env.PORTAL_USERNAME);
    await page.fill(passSel, env.PORTAL_PASSWORD);

    await dismissAnnouncements(page);

    const challengeStartedAt = Date.now() - 2000;
    try {
      await page.click(submitSel, { timeout: 10000 });
    } catch (err) {
      console.log(`[portal] page.click biasa gagal (${err.message}), mencoba dismiss ulang & force click...`);
      await dismissAnnouncements(page);
      try {
        await page.locator(submitSel).click({ force: true, timeout: 5000 });
      } catch {
        await page.press(passSel, 'Enter').catch(() => {});
      }
    }
    console.log('[portal] Form login dikirim, menunggu verifikasi email / dashboard...');

    await Promise.race([
      page.waitForURL(/\?user=|magiclink|dashboard|home|verify|2fa/i, { timeout: 25000 }).catch(() => null),
      page.waitForLoadState('networkidle', { timeout: 25000 }).catch(() => null),
    ]);
    await page.waitForTimeout(1000);

    const pageText = (await page.locator('body').innerText().catch(() => '')) || '';
    const urlNow = page.url();
    const waitingForEmail =
      /\?user=/i.test(urlNow) ||
      /melanjutkan login|Login Two Step|cek email|periksa email|check your email|magic ?link|two[-\s]?step/i.test(
        pageText
      );

    const otpFound = waitingForEmail
      ? null
      : await findOtpInput(page, env.PORTAL_SELECTOR_OTP_INPUT, Number(env.OTP_DETECT_MS || 8000));

    const needsChallenge = waitingForEmail || Boolean(otpFound);

    if (needsChallenge) {
      console.log(
        waitingForEmail
          ? '[portal] Halaman menunggu verifikasi email (magic link) terdeteksi.'
          : `[portal] Form OTP terdeteksi (${otpFound.selector}).`
      );

      const challenge = await fetchLoginChallenge({
        credentialsPath: env.GOOGLE_CREDENTIALS_PATH,
        tokenPath: env.GMAIL_TOKEN_PATH,
        from: env.GMAIL_OTP_FROM,
        subject: env.GMAIL_OTP_SUBJECT,
        afterMs: challengeStartedAt,
        waitMs: Number(env.OTP_WAIT_MS || 180000),
        pollIntervalMs: Number(env.OTP_POLL_INTERVAL_MS || 4000),
        portalHost: (() => {
          try {
            return new URL(env.PORTAL_URL).host;
          } catch {
            return 'sso.mercubuana-yogya.ac.id';
          }
        })(),
      });

      if (challenge.type === 'magiclink') {
        console.log(`[portal] Membuka magic link dari email...`);
        console.log(`[portal] ${challenge.value.slice(0, 80)}...`);
        await page.goto(challenge.value, { waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle').catch(() => {});
        await page.waitForTimeout(1500);
        console.log('[portal] Magic link dibuka.');
      } else {
        const input =
          otpFound ||
          (await findOtpInput(page, env.PORTAL_SELECTOR_OTP_INPUT, 10000));
        if (!input) {
          throw new Error('Email berisi OTP numerik tetapi form OTP tidak ditemukan di halaman.');
        }
        await input.locator.fill(challenge.value);
        const otpSubmitSel = env.PORTAL_SELECTOR_OTP_SUBMIT || '#login-btn, button[type="submit"]';
        const submitBtn = page.locator(otpSubmitSel).first();
        if ((await submitBtn.count()) > 0) await submitBtn.click();
        else await input.locator.press('Enter');
        await page.waitForLoadState('networkidle').catch(() => {});
        console.log('[portal] OTP dikirim.');
      }
    } else {
      console.log('[portal] Tidak ada challenge email — lanjut.');
    }

    await page.waitForTimeout(1500);
    console.log(`[portal] URL sekarang: ${page.url()}`);

    if (!(await isLoggedIn(page, env))) {
      throw new Error(
        'Login belum selesai setelah challenge email. Periksa magic link di Gmail mahasiswa.'
      );
    }

    await saveAuthState(context, env);
    return { browser, context, page };
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
}

async function loginPortal(env) {
  const reuse = String(env.AUTH_REUSE ?? 'true') !== 'false';

  if (reuse) {
    const session = await tryReuseSession(env);
    if (session) return session;
  }

  return performFullLogin(env);
}


/**
 * Ambil halaman kerja Playwright (handle redirect e-learning yang buka tab baru).
 */
async function gotoElearning(context, page, env) {
  const timeout = Number(env.PLAYWRIGHT_TIMEOUT || 60000);

  if (env.ELEARNING_URL) {
    console.log(`[scrape] Navigasi ke ${env.ELEARNING_URL}`);
    const popupPromise = context
      .waitForEvent('page', { timeout: 10000 })
      .catch(() => null);

    await page.goto(env.ELEARNING_URL, { waitUntil: 'domcontentloaded', timeout });
    const popup = await popupPromise;
    if (popup) {
      await popup.waitForLoadState('domcontentloaded').catch(() => {});
      console.log(`[scrape] E-Learning terbuka di tab baru: ${popup.url()}`);
      return popup;
    }
    return page;
  }

  // Fallback: klik tombol "E-Learning Portal" di dashboard SSO
  const link = page.getByRole('link', { name: /e-learning\s*portal/i }).first();
  const btn = page.getByText(/e-learning\s*portal/i).first();
  const target = (await link.count()) > 0 ? link : btn;

  if ((await target.count()) > 0) {
    console.log('[scrape] Mengklik "E-Learning Portal"...');
    const popupPromise = context.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await target.click();
    const popup = await popupPromise;
    if (popup) {
      await popup.waitForLoadState('domcontentloaded').catch(() => {});
      return popup;
    }
    await page.waitForLoadState('domcontentloaded');
    return page;
  }

  console.warn('[scrape] Menu E-Learning tidak ditemukan; scrape halaman saat ini.');
  return page;
}

/**
 * Scraping Moodle UMBY: Course Overview + Timeline (+ opsional tiap course).
 */
async function scrapeElearning(page, env, context, options = {}) {
  const timeout = Number(env.PLAYWRIGHT_TIMEOUT || 60000);
  const includeCourses = options.includeCourses !== false;
  const includeAssignDetails = options.includeAssignDetails !== false;
  const courseQuery = String(options.courseQuery || '').trim().toLowerCase();
  const workPage = await gotoElearning(context || page.context(), page, env);

  // Tunggu konten Moodle
  await Promise.race([
    workPage.waitForSelector('#block-region-content, .block_timeline, .course-info-container, #page-header, .dashboard-card', {
      timeout,
    }).catch(() => null),
    workPage.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => null),
  ]);
  await workPage.waitForTimeout(800);

  console.log(`[scrape] Halaman kerja: ${workPage.url()} | title: ${await workPage.title()}`);

  // Jika redirect kembali ke SSO login, gagal jelas
  if (/sso\.mercubuana-yogya\.ac\.id\/?$|\/login/i.test(workPage.url())) {
    const stillLogin = await workPage.locator('input[name="username"]').isVisible().catch(() => false);
    if (stillLogin) {
      throw new Error('E-Learning redirect gagal — sesi SSO belum valid (login/OTP belum sukses).');
    }
  }

  // Perluas filter Timeline ke rentang lebih panjang bila ada
  try {
    const filter = workPage.locator('.block_timeline select, [data-region="filter"] select').first();
    if ((await filter.count()) > 0) {
      const options = await filter.locator('option').allTextContents();
      const prefer =
        options.find((o) => /all|semua|30|60|90|month|bulan/i.test(o)) ||
        options.find((o) => /7|week|minggu/i.test(o));
      if (prefer) {
        await filter.selectOption({ label: prefer.trim() }).catch(async () => {
          await filter.selectOption({ index: options.length - 1 }).catch(() => {});
        });
        await workPage.waitForTimeout(600);
      }
    }
  } catch {
    /* optional */
  }

  const contentSel =
    env.ELEARNING_SELECTOR ||
    '#region-main, .block_timeline, .block_myoverview, #block-region-content, body';

  const dashboard = await workPage.evaluate((selector) => {
    const roots = [];
    selector.split(',').forEach((s) => {
      document.querySelectorAll(s.trim()).forEach((el) => roots.push(el));
    });
    if (!roots.length) roots.push(document.body);

    const text = roots
      .map((el) => el.innerText || '')
      .join('\n\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const courses = Array.from(
      document.querySelectorAll(
        [
          '.course-info-container a',
          '.coursename a',
          'a.aalink.coursename',
          '.dashboard-card a',
          '[data-region="course-content"] a',
          '.card-img-overlay a',
          'a[href*="/course/view.php"]',
        ].join(', ')
      )
    )
      .map((a) => ({
        title: (a.textContent || '').trim().replace(/\s+/g, ' '),
        href: a.href,
      }))
      .filter(
        (c) =>
          c.title &&
          c.href &&
          /\/course\/view\.php/i.test(c.href) &&
          !/star this course|star for|dashboard|calendar|preferences/i.test(c.title)
      );

    // dedupe by href
    const seen = new Set();
    const uniqueCourses = courses.filter((c) => {
      if (seen.has(c.href)) return false;
      seen.add(c.href);
      return true;
    });

    return {
      text,
      title: document.title,
      url: location.href,
      courses: uniqueCourses.slice(0, 20),
    };
  }, contentSel);

  let combinedText = `=== DASHBOARD E-LEARNING ===\nURL: ${dashboard.url}\nTitle: ${dashboard.title}\n\n${dashboard.text}`;
  const assignHrefs = new Set();

  function noteAssignHref(href) {
    if (href && /\/mod\/assign\/view\.php/i.test(href)) {
      // normalisasi: buang hash / param sesi yang bikin duplikat
      try {
        const u = new URL(href);
        u.hash = '';
        u.searchParams.delete('sesskey');
        assignHrefs.add(u.toString());
      } catch {
        assignHrefs.add(href);
      }
    }
  }

  let calendarText = '';
  const maxCourses = Number(options.maxCourses || env.ELEARNING_MAX_COURSES || 12);
  let courses = dashboard.courses.slice(0, maxCourses);
  if (courseQuery) {
    courses = dashboard.courses.filter((c) =>
      String(c.title || '').toLowerCase().includes(courseQuery)
    );
  }
  if (!includeCourses) {
    courses = [];
  }

  const maxSections = Number(env.ELEARNING_MAX_SECTIONS || 30);
  const maxAssigns = Number(env.ELEARNING_MAX_ASSIGNS || 15);
  const maxQuizzes = Number(env.ELEARNING_MAX_QUIZZES || 15);
  const includeQuizDetails = options.includeQuizDetails ?? includeAssignDetails;
  const includeForums = options.includeForums ?? includeCourses;
  const assignTimeout = Math.min(Number(env.ELEARNING_ASSIGN_TIMEOUT || 20000), timeout);
  const calUrl = new URL('/calendar/view.php?view=upcoming', workPage.url()).href;

  console.log(
    `[scrape] Fetch paralel kalender + ${courses.length} course (concurrency=6)...`
  );

  const fetched = await workPage.evaluate(
    async ({
      calUrl,
      courses,
      maxSections,
      includeAssignDetails,
      includeQuizDetails,
      includeForums,
      maxAssigns,
      maxQuizzes,
      assignTimeout,
    }) => {
      async function fetchDoc(url, timeoutMs = 20000) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const resp = await fetch(url, { credentials: 'same-origin', signal: ctrl.signal });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const html = await resp.text();
          return new DOMParser().parseFromString(html, 'text/html');
        } finally {
          clearTimeout(timer);
        }
      }

      async function mapLimit(items, limit, fn) {
        const out = new Array(items.length);
        let idx = 0;
        const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
          while (idx < items.length) {
            const cur = idx++;
            try {
              out[cur] = await fn(items[cur], cur);
            } catch (err) {
              out[cur] = { __error: err?.message || String(err) };
            }
          }
        });
        await Promise.all(workers);
        return out;
      }

      function activityType(el) {
        const cls = el.className || '';
        const href = el.querySelector('a.aalink, a[href*="/mod/"]')?.getAttribute('href') || '';
        if (/modtype_assign|\/mod\/assign\//i.test(`${cls} ${href}`)) return 'tugas';
        if (/modtype_quiz|\/mod\/quiz\//i.test(`${cls} ${href}`)) return 'kuis';
        if (/modtype_forum|\/mod\/forum\//i.test(`${cls} ${href}`)) return 'forum';
        if (/modtype_resource|\/mod\/resource\//i.test(`${cls} ${href}`)) return 'file';
        if (/modtype_url|\/mod\/url\//i.test(`${cls} ${href}`)) return 'link';
        if (/modtype_page|\/mod\/page\//i.test(`${cls} ${href}`)) return 'halaman';
        if (/modtype_label/i.test(cls)) return 'label';
        return 'aktivitas';
      }

      function absUrl(raw, base) {
        if (!raw) return '';
        try {
          return new URL(raw, base).href;
        } catch {
          return raw;
        }
      }

      function extractActivities(doc, baseUrl, fallbackSection) {
        const items = [];
        const seen = new Set();
        doc.querySelectorAll('li.activity[data-id], li.activity').forEach((el) => {
          const card = el.querySelector('[data-region="activity-card"], .activity-item') || el;
          const descNode = el.querySelector(
            '.activity-altcontent, .activity-description, .activity-description-content, [data-region="activity-description"]'
          );
          const desc = (descNode?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 600);
          const name =
            card.getAttribute('data-activityname') ||
            el.querySelector('.instancename, .activityname a, a.aalink')?.textContent ||
            '';
          let title = name.replace(/\s+/g, ' ').replace(/\s*File\s*$/i, '').trim();
          if (!title && desc) title = desc.slice(0, 80) + (desc.length > 80 ? '…' : '');
          if (!title || title.length < 2 || /^new section$/i.test(title)) return;

          const rawHref = el.querySelector('a.aalink, a[href*="/mod/"]')?.getAttribute('href') || '';
          const href = absUrl(rawHref, baseUrl);
          const id =
            el.getAttribute('data-id') ||
            (href.match(/[?&](?:id|cmid)=(\d+)/i) || [])[1] ||
            '';

          const sectionEl = el.closest('li.section, li.course-section');
          const section =
            (
              sectionEl?.getAttribute('data-sectionname') ||
              sectionEl?.querySelector('h3.sectionname a, h3.sectionname, .sectionname')?.textContent ||
              fallbackSection ||
              ''
            )
              .replace(/\s+/g, ' ')
              .trim();

          const key = id || href || title;
          if (seen.has(key)) return;
          seen.add(key);

          items.push({ id, type: activityType(el), title, href, section, desc });
        });
        return items;
      }

      function extractSections(doc, baseUrl) {
        const sections = [];
        const secSeen = new Set();

        function pushSection(name, rawHref, id) {
          const cleanName = String(name || '').replace(/\s+/g, ' ').trim();
          if (!cleanName || /^new section$|^jump to|^main course|^general$/i.test(cleanName)) return;
          const cleanHref = absUrl(rawHref, baseUrl);
          const secId =
            String(id || '').trim() || (cleanHref.match(/[?&]id=(\d+)/i) || [])[1] || '';
          const key = secId || cleanHref || cleanName.toLowerCase();
          if (secSeen.has(key)) return;
          secSeen.add(key);
          sections.push({ id: secId, name: cleanName, href: cleanHref });
        }

        doc
          .querySelectorAll('.section-item, li.section, li.course-section, [data-for="section_title"]')
          .forEach((el) => {
            const header =
              el.matches?.('[data-for="section_title"]') && el.tagName !== 'H3'
                ? el
                : el.querySelector?.('.course-section-header[data-for="section_title"], [data-for="section_title"]') ||
                  el;
            const name =
              header.getAttribute?.('data-sectionname') ||
              el.getAttribute?.('data-sectionname') ||
              el.querySelector?.('h3.sectionname a, h3.sectionname, .sectionname a, .sectionname')?.textContent ||
              header.querySelector?.('h3.sectionname a, a[href*="/course/section.php"]')?.textContent ||
              header.getAttribute?.('aria-label') ||
              '';
            const href =
              el.querySelector?.('h3.sectionname a, a[href*="/course/section.php"]')?.getAttribute('href') ||
              header.querySelector?.('a[href*="/course/section.php"]')?.getAttribute('href') ||
              '';
            const id =
              header.getAttribute?.('data-id') ||
              el.getAttribute?.('data-id') ||
              el.querySelector?.('[data-id]')?.getAttribute('data-id') ||
              '';
            pushSection(name, href, id);
          });

        doc
          .querySelectorAll(
            'h3.sectionname a[href*="/course/section.php"], a[href*="/course/section.php"], option[value*="/course/section.php"]'
          )
          .forEach((el) => {
            if (el.tagName === 'OPTION') {
              pushSection(el.textContent, el.getAttribute('value'), '');
            } else {
              pushSection(el.textContent, el.getAttribute('href'), '');
            }
          });

        return sections.slice(0, 60);
      }

      // 1. Kalender + Courses secara paralel
      const [calRes, courseResults] = await Promise.all([
        fetchDoc(calUrl)
          .then((doc) => {
            const main = doc.querySelector('#region-main, .maincalendar, body');
            return (main?.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 20000);
          })
          .catch((err) => `__ERR:${err.message}`),
        mapLimit(courses, 6, async (course) => {
          const doc = await fetchDoc(course.href);
          const main = doc.querySelector('#region-main, #page-content, .course-content') || doc.body;
          return {
            title: course.title,
            url: course.href,
            text: (main?.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 6000),
            items: extractActivities(doc, course.href, ''),
            sections: extractSections(doc, course.href),
          };
        }),
      ]);

      // 2. Semua section.php di seluruh course secara paralel
      const sectionTasks = [];
      for (const c of courseResults) {
        if (!c || c.__error) continue;
        const secLinks = (c.sections || [])
          .filter((s) => s.href && /section\.php/i.test(s.href))
          .slice(0, maxSections);
        for (const sec of secLinks) {
          sectionTasks.push({ courseTitle: c.title, sec });
        }
      }

      const sectionResults = await mapLimit(sectionTasks, 6, async ({ courseTitle, sec }) => {
        const doc = await fetchDoc(sec.href);
        const sectionName =
          doc.querySelector('li.course-section[data-sectionname]')?.getAttribute('data-sectionname') ||
          doc.querySelector('h3.sectionname a, h3.sectionname')?.textContent ||
          sec.name;
        return {
          courseTitle,
          sectionName: (sectionName || sec.name || '').replace(/\s+/g, ' ').trim(),
          items: extractActivities(doc, sec.href, sec.name),
        };
      });

      // 3. Kumpulkan assign, quiz, dan forum hrefs unik lalu fetch paralel
      const assignSet = new Set();
      const quizSet = new Set();
      const forumMap = new Map();

      function normalizeModUrl(href) {
        try {
          const u = new URL(href);
          u.hash = '';
          u.searchParams.delete('sesskey');
          return u.toString();
        } catch {
          return href;
        }
      }

      const noteItemLinks = (it, courseTitle) => {
        const href = it?.href || '';
        if (!href) return;
        const clean = normalizeModUrl(href);
        if (/\/mod\/assign\/view\.php/i.test(clean)) assignSet.add(clean);
        else if (/\/mod\/quiz\/view\.php/i.test(clean)) quizSet.add(clean);
        else if (/\/mod\/forum\/view\.php/i.test(clean) && !forumMap.has(clean)) {
          forumMap.set(clean, { courseTitle, forumTitle: it.title || 'Forum', href: clean });
        }
      };

      for (const c of courseResults) {
        for (const it of c?.items || []) noteItemLinks(it, c.title);
      }
      for (const s of sectionResults) {
        for (const it of s?.items || []) noteItemLinks(it, s.courseTitle);
      }

      function pickLabelValue(text, rawText, labels) {
        for (const label of labels) {
          const re = new RegExp(`${label}\\s*:\\s*([^\\n\\r]+)`, 'i');
          const hit = text.match(re) || rawText.match(re);
          if (hit) return String(hit[1] || '').replace(/\s+/g, ' ').trim().slice(0, 140);
        }
        return '';
      }

      const assignList = includeAssignDetails ? [...assignSet].slice(0, maxAssigns) : [];
      const quizList = includeQuizDetails ? [...quizSet].slice(0, maxQuizzes) : [];
      const forumList = includeForums ? [...forumMap.values()].slice(0, 20) : [];

      const [assignDetails, quizDetails, forumDiscussions] = await Promise.all([
        mapLimit(assignList, 6, async (href) => {
          const doc = await fetchDoc(href, assignTimeout);
          const descNode = doc.querySelector(
            '#region-main .activity-description, .activity-description, [data-region="activity-description"]'
          );
          const descRaw = String(descNode?.textContent || '');
          const desc = descRaw.replace(/\s+/g, ' ').trim().slice(0, 800);

          const datesRoot =
            doc.querySelector('#region-main .activity-dates, .activity-dates, .assignment-status') ||
            doc.querySelector('#region-main') ||
            doc.body;
          const datesText = String(datesRoot?.textContent || '').slice(0, 4000);

          const opened = pickLabelValue(datesText, descRaw, [
            'Opened',
            'Dibuka',
            'Allow submissions from',
            'Mulai',
          ]);
          const due = pickLabelValue(datesText, descRaw, [
            'Due date',
            'Due',
            'Ditutup',
            'Tenggat',
            'Cutoff date',
            'Cutoff',
          ]);

          const statusMap = {};
          doc.querySelectorAll('.submissionstatustable tr, .generaltable tr').forEach((tr) => {
            const k = (tr.querySelector('th, td:first-child')?.textContent || '')
              .replace(/\s+/g, ' ')
              .trim()
              .toLowerCase();
            const v = (tr.querySelector('td:last-child')?.textContent || '')
              .replace(/\s+/g, ' ')
              .trim();
            if (k && v && k !== v.toLowerCase()) statusMap[k] = v;
          });

          const idMatch = href.match(/[?&]id=(\d+)/i);
          return {
            id: idMatch ? idMatch[1] : '',
            href,
            type: 'tugas',
            desc,
            opened,
            due,
            deadline: due || '',
            submission_status: statusMap['submission status'] || statusMap['status pengajuan'] || '',
            grading_status: statusMap['grading status'] || statusMap['status penilaian'] || '',
            time_remaining: statusMap['time remaining'] || statusMap['waktu tersisa'] || '',
            grade: statusMap['grade'] || statusMap['nilai'] || '',
          };
        }),
        mapLimit(quizList, 6, async (href) => {
          const doc = await fetchDoc(href, assignTimeout);
          const mainText = String(doc.querySelector('#region-main')?.textContent || '')
            .replace(/\s*(Time limit|Grading method|Attempts allowed|Batas waktu|Metode penilaian|Percobaan yang diperbolehkan)\s*:/gi, '\n$1:')
            .slice(0, 6000);
          const descNode = doc.querySelector(
            '#region-main .quizinfo, #region-main .activity-description, .activity-description'
          );
          const descRaw = String(descNode?.textContent || '');
          const desc = descRaw.replace(/\s+/g, ' ').trim().slice(0, 600);

          const opened = pickLabelValue(mainText, descRaw, ['Opened', 'Dibuka']);
          const closes = pickLabelValue(mainText, descRaw, ['Closes', 'Ditutup', 'Due']);
          const time_limit = pickLabelValue(mainText, mainText, ['Time limit', 'Batas waktu']);
          const attempts_allowed = pickLabelValue(mainText, mainText, [
            'Attempts allowed',
            'Percobaan yang diperbolehkan',
          ]);
          const grading_method = pickLabelValue(mainText, mainText, ['Grading method', 'Metode penilaian']);
          const grade =
            (doc.querySelector('#feedback h3, .quizattemptsummary .c3, .quizgradefeedback')?.textContent || '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 120);

          const idMatch = href.match(/[?&]id=(\d+)/i);
          return {
            id: idMatch ? idMatch[1] : '',
            href,
            type: 'kuis',
            desc,
            opened,
            due: closes,
            deadline: closes || '',
            time_limit,
            attempts_allowed,
            grading_method,
            grade,
          };
        }),
        mapLimit(forumList, 6, async (f) => {
          const doc = await fetchDoc(f.href, assignTimeout);
          const posts = [];
          doc.querySelectorAll('table.discussion-list tbody tr, tr.discussion').forEach((tr) => {
            const topicLink = tr.querySelector('th a, td.topic a, a[href*="discuss.php"]');
            const title = (topicLink?.textContent || '').replace(/\s+/g, ' ').trim();
            if (!title) return;
            const href = absUrl(topicLink?.getAttribute('href') || '', f.href);
            const author = (tr.querySelector('.author, td:nth-child(2)')?.textContent || '')
              .replace(/\s+/g, ' ')
              .trim();
            const date = (tr.querySelector('time, .lastpost, td:last-child')?.textContent || '')
              .replace(/\s+/g, ' ')
              .trim();
            posts.push({
              matkul: f.courseTitle,
              forum: f.forumTitle,
              judul: title,
              penulis: author,
              tanggal: date,
              url: href,
            });
          });
          return posts;
        }),
      ]);

      return {
        calRes,
        courseResults,
        sectionResults,
        assignDetails,
        quizDetails,
        forumDiscussions: forumDiscussions.flat().filter((p) => p && !p.__error),
      };
    },
    {
      calUrl,
      courses,
      maxSections,
      includeAssignDetails,
      includeQuizDetails,
      includeForums,
      maxAssigns,
      maxQuizzes,
      assignTimeout,
    }
  );

  if (typeof fetched.calRes === 'string' && !fetched.calRes.startsWith('__ERR:')) {
    calendarText = fetched.calRes;
    combinedText += `\n\n=== CALENDAR UPCOMING ===\n${calendarText}`;
  } else if (typeof fetched.calRes === 'string') {
    console.warn(`[scrape] Kalender gagal: ${fetched.calRes.slice(6)}`);
  }

  for (const c of fetched.courseResults || []) {
    if (!c || c.__error) {
      console.warn(`[scrape] Gagal buka course: ${c?.__error || 'unknown'}`);
      continue;
    }
    combinedText += `\n\n=== COURSE: ${c.title} ===\nURL: ${c.url}\n`;
    if (c.items.length) {
      combinedText += `Items:\n`;
      for (const it of c.items) {
        combinedText += `- ITEM_JSON:${JSON.stringify(it)}\n`;
      }
    }
    if (c.sections.length) {
      combinedText += `Sections:\n`;
      for (const s of c.sections.slice(0, 50)) {
        combinedText += `- ITEM_JSON:${JSON.stringify({
          id: s.id || '',
          type: 'section',
          title: s.name,
          href: s.href || '',
          section: s.name,
          desc: '',
        })}\n`;
        combinedText += `- SECTION|name=${s.name}|url=${s.href || ''}|id=${s.id || ''}\n`;
      }
    }
    combinedText += `\n${c.text.slice(0, 6000)}`;
  }

  for (const s of fetched.sectionResults || []) {
    if (!s || s.__error || !s.items?.length) continue;
    combinedText += `\n=== SECTION: ${s.sectionName} @ ${s.courseTitle} ===\nItems:\n`;
    for (const it of s.items) {
      combinedText += `- ITEM_JSON:${JSON.stringify(it)}\n`;
    }
  }

  for (const detail of fetched.assignDetails || []) {
    if (!detail || detail.__error) continue;
    combinedText += `\n=== ASSIGN_DETAIL: __ASSIGN__ ===\n- ITEM_JSON:${JSON.stringify(detail)}\n`;
  }

  for (const detail of fetched.quizDetails || []) {
    if (!detail || detail.__error) continue;
    combinedText += `\n=== QUIZ_DETAIL: __QUIZ__ ===\n- ITEM_JSON:${JSON.stringify(detail)}\n`;
  }

  console.log(`[scrape] Total teks dikumpulkan: ${combinedText.length} karakter`);

  if (combinedText.length < 80) {
    throw new Error(
      'Konten E-Learning terlalu pendek. Pastikan login sukses dan ELEARNING_URL benar.'
    );
  }

  return {
    text: combinedText,
    html: '',
    title: dashboard.title,
    url: dashboard.url,
    courses: dashboard.courses,
    dashboardText: dashboard.text,
    calendarText,
    forumDiscussions: fetched.forumDiscussions || [],
  };
}

module.exports = { loginPortal, scrapeElearning };
