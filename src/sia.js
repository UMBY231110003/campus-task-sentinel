/**
 * Scraper Sistem Informasi Akademik (SIA) UMBY via Playwright.
 * Mengambil jadwal perkuliahan, presensi, SKS, dosen, ruang, dan ringkasan akademik.
 */

async function gotoSia(context, page, env) {
  const timeout = Number(env.PLAYWRIGHT_TIMEOUT || 60000);
  const siaLink = page.locator('a[href*="sistem-informasi-akademik-sia"]').first();

  if ((await siaLink.count()) === 0) {
    const homeUrl = new URL('/home', env.PORTAL_URL).href;
    await page.goto(homeUrl, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForTimeout(1000);
  }

  if ((await siaLink.count()) === 0) {
    throw new Error('Tautan Sistem Informasi Akademik (SIA) tidak ditemukan di dashboard SSO.');
  }

  console.log('[sia] Membuka Sistem Informasi Akademik (SIA)...');
  const popupPromise = context.waitForEvent('page', { timeout: 10000 }).catch(() => null);
  await siaLink.click();
  const popup = await popupPromise;
  const siaPage = popup || page;

  await siaPage.waitForLoadState('domcontentloaded', { timeout }).catch(() => {});
  await siaPage.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await siaPage.waitForTimeout(1500);

  const title = await siaPage.title().catch(() => '');
  if (/blocked/i.test(title)) {
    throw new Error(`Akses SIA diblokir WAF (${siaPage.url()}).`);
  }

  return siaPage;
}

async function scrapeSiaJadwal(page, env, context, options = {}) {
  const timeout = Number(env.PLAYWRIGHT_TIMEOUT || 60000);
  const siaPage = await gotoSia(context || page.context(), page, env);

  const dashboardData = await siaPage.evaluate(() => {
    const bodyText = (document.body?.innerText || '').replace(/\r/g, '');
    const pick = (re) => {
      const m = bodyText.match(re);
      return m ? m[1].trim() : '';
    };

    const tables = Array.from(document.querySelectorAll('table')).map((tbl) => ({
      headers: Array.from(tbl.querySelectorAll('thead th, tr:first-child th')).map((th) =>
        th.innerText.trim().toUpperCase()
      ),
      rows: Array.from(tbl.querySelectorAll('tbody tr')).map((tr) =>
        Array.from(tr.querySelectorAll('td')).map((td) =>
          td.innerText.trim().replace(/\s+/g, ' ')
        )
      ),
    }));

    const kelasTable = tables.find(
      (t) => t.headers.includes('MATA KULIAH') && t.headers.includes('PRESENSI')
    );

    const kelasList = (kelasTable?.rows || [])
      .filter((r) => r.length >= 6 && /^\d+$/.test(r[0]))
      .map((r) => ({
        no: Number(r[0]),
        mata_kuliah: r[1] || '',
        kelas_sks: r[2] || '',
        dosen: r[3] || '',
        jadwal_ruang: r[4] || '',
        presensi: r[5] || '',
        nilai: r[6] || '',
      }));

    return {
      url: location.href,
      summary: {
        nama: pick(/Selamat Datang,\s*([^\n]+)/i),
        nim: pick(/NIM:\s*([^\n•]+)/i),
        dosen_pa: pick(/Dosen PA:\s*([^\n•]+)/i),
        status: pick(/Status:\s*([^\n•]+)/i),
        semester_ditempuh: pick(/SEMESTER DITEMPUH\s*\n\s*([^\n]+)/i),
        ipk: pick(/IPK KUMULATIF\s*\n\s*([^\n/]+)/i),
        ips_terakhir: pick(/IPS TERAKHIR\s*\n\s*([^\n/]+)/i),
        total_sks: pick(/TOTAL SKS TEMPUH\s*\n\s*([^\n]+)/i),
      },
      kelas_diambil: kelasList,
    };
  });

  const jadwalUrl = 'https://sia.mercubuana-yogya.ac.id/mahasiswa/perkuliahan/jadwalmhskuliah';
  console.log(`[sia] Membuka jadwal mahasiswa: ${jadwalUrl}`);
  await siaPage.goto(jadwalUrl, { waitUntil: 'domcontentloaded', timeout });
  await siaPage.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await siaPage.waitForTimeout(1000);

  const jadwalRows = await siaPage.evaluate(() => {
    const tables = Array.from(document.querySelectorAll('table')).map((tbl) => ({
      headers: Array.from(tbl.querySelectorAll('thead th, tr:first-child th')).map((th) =>
        th.innerText.trim().toUpperCase()
      ),
      rows: Array.from(tbl.querySelectorAll('tbody tr')).map((tr) =>
        Array.from(tr.querySelectorAll('td')).map((td) =>
          td.innerText.trim().replace(/\s+/g, ' ')
        )
      ),
    }));

    const jadwalTbl = tables.find(
      (t) => t.headers.includes('HARI') && t.headers.includes('MATA KULIAH')
    );

    return (jadwalTbl?.rows || [])
      .filter((r) => r.length >= 9 && /^\d+$/.test(r[0]))
      .map((r) => ({
        no: Number(r[0]),
        hari: r[1] || '',
        mulai: r[2] || '',
        selesai: r[3] || '',
        kode_mk: r[4] || '',
        mata_kuliah: r[5] || '',
        kelas: r[6] || '',
        dosen: r[7] || '',
        ruang: r[8] || '',
      }));
  });

  const kelasByKode = new Map();
  for (const k of dashboardData.kelas_diambil) {
    const codeMatch = k.mata_kuliah.match(/\b([A-Z]{2,5}\d{4,})\b/);
    if (codeMatch) kelasByKode.set(codeMatch[1], k);
  }

  let jadwal = jadwalRows.map((item) => {
    const extra = kelasByKode.get(item.kode_mk) || {};
    return {
      ...item,
      sks: extra.kelas_sks || '',
      presensi: extra.presensi || '',
      nilai: extra.nilai || '',
      dosen: extra.dosen || item.dosen,
    };
  });

  const hariFilter = String(options.hari || '').trim().toLowerCase();
  if (hariFilter) {
    jadwal = jadwal.filter((j) => j.hari.toLowerCase().includes(hariFilter));
  }

  return {
    source: 'SIA UMBY (live)',
    url: siaPage.url(),
    fetched_at: new Date().toISOString(),
    mahasiswa: dashboardData.summary,
    jadwal,
    kelas_diambil: dashboardData.kelas_diambil,
  };
}

async function scrapeSiaRiwayatStudi(page, env, context, options = {}) {
  const timeout = Number(env.PLAYWRIGHT_TIMEOUT || 60000);
  const siaPage = await gotoSia(context || page.context(), page, env);

  const meta = await siaPage.evaluate(() => {
    const sel = Array.from(document.querySelectorAll('select')).find((s) =>
      Array.from(s.options).some((o) => /^\d{5}$/.test(o.value))
    );
    const options = sel
      ? Array.from(sel.options).map((o) => ({
          label: o.textContent.replace(/\s+/g, ' ').trim(),
          value: o.value,
          selected: o.selected,
        }))
      : [];
    return { periode_options: options };
  });

  const periodeQuery = String(options.periode || '').trim();
  let selectedPeriode = meta.periode_options.find((o) => o.selected) || meta.periode_options[0] || null;

  if (periodeQuery && meta.periode_options.length) {
    const target = meta.periode_options.find(
      (o) =>
        o.value === periodeQuery ||
        o.label.toLowerCase().includes(periodeQuery.toLowerCase())
    );
    if (target && !target.selected) {
      const selLoc = siaPage.locator('select').filter({ has: siaPage.locator(`option[value="${target.value}"]`) }).first();
      await selLoc.selectOption(target.value);
      await siaPage.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      await siaPage.waitForTimeout(800);
      selectedPeriode = target;
    }
  }

  const data = await siaPage.evaluate(() => {
    const bodyText = (document.body?.innerText || '').replace(/\r/g, '');
    const pick = (re) => {
      const m = bodyText.match(re);
      return m ? m[1].trim() : '';
    };

    const tables = Array.from(document.querySelectorAll('table')).map((tbl) => ({
      headers: Array.from(tbl.querySelectorAll('thead th, tr:first-child th')).map((th) =>
        th.innerText.trim().toUpperCase()
      ),
      rows: Array.from(tbl.querySelectorAll('tbody tr')).map((tr) =>
        Array.from(tr.querySelectorAll('td')).map((td) =>
          td.innerText.trim().replace(/\s+/g, ' ')
        )
      ),
    }));

    const riwayatTbl = tables.find(
      (t) => t.headers.includes('SEMESTER') && t.headers.includes('IPK')
    );
    const riwayat_semester = (riwayatTbl?.rows || [])
      .filter((r) => r.length >= 8)
      .map((r) => ({
        semester: r[0] || '',
        periode: r[1] || '',
        sks_sem: r[2] || '',
        sks_kum: r[3] || '',
        ips: r[4] || '',
        ipk: r[5] || '',
        batas_sks: r[6] || '',
        status: r[7] || '',
      }));

    const kelasTbl = tables.find(
      (t) => t.headers.includes('MATA KULIAH') && t.headers.includes('PRESENSI')
    );
    const kelas_diambil = (kelasTbl?.rows || [])
      .filter((r) => r.length >= 6 && /^\d+$/.test(r[0]))
      .map((r) => ({
        no: Number(r[0]),
        mata_kuliah: r[1] || '',
        kelas_sks: r[2] || '',
        dosen: r[3] || '',
        jadwal_ruang: r[4] || '',
        presensi: r[5] || '',
        nilai: r[6] || '',
      }));

    return {
      url: location.href,
      mahasiswa: {
        nama: pick(/Selamat Datang,\s*([^\n]+)/i),
        nim: pick(/NIM:\s*([^\n•]+)/i),
        dosen_pa: pick(/Dosen PA:\s*([^\n•]+)/i),
        status: pick(/Status:\s*([^\n•]+)/i),
        semester_ditempuh: pick(/SEMESTER DITEMPUH\s*\n\s*([^\n]+)/i),
        ipk: pick(/IPK KUMULATIF\s*\n\s*([^\n/]+)/i),
        ips_terakhir: pick(/IPS TERAKHIR\s*\n\s*([^\n/]+)/i),
        total_sks: pick(/TOTAL SKS TEMPUH\s*\n\s*([^\n]+)/i),
      },
      riwayat_semester,
      kelas_diambil,
    };
  });

  return {
    source: 'SIA UMBY (live)',
    url: data.url,
    fetched_at: new Date().toISOString(),
    selected_periode: selectedPeriode?.label || '',
    periode_options: meta.periode_options.map((o) => `${o.label} (${o.value})`),
    mahasiswa: data.mahasiswa,
    riwayat_semester: data.riwayat_semester,
    kelas_diambil: data.kelas_diambil,
  };
}

async function scrapeSiaProfil(page, env, context) {
  const timeout = Number(env.PLAYWRIGHT_TIMEOUT || 60000);
  const siaPage = await gotoSia(context || page.context(), page, env);
  const url = 'https://sia.mercubuana-yogya.ac.id/mahasiswa/biomhs/detailmahasiswa';
  console.log(`[sia] Membuka profil mahasiswa: ${url}`);
  await siaPage.goto(url, { waitUntil: 'domcontentloaded', timeout });
  await siaPage.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  await siaPage.waitForTimeout(500);

  const profil = await siaPage.evaluate(() => {
    const fields = {};
    const formGroups = document.querySelectorAll('.form-group, .row .col-md-6, .row .col-sm-6, tr');
    formGroups.forEach((grp) => {
      const labelEl = grp.querySelector('label, th');
      const ctrl = grp.querySelector('input:not([type="hidden"]), select, textarea');
      if (!labelEl || !ctrl) return;
      const label = labelEl.textContent.replace(/\*/g, '').replace(/\s+/g, ' ').trim();
      if (!label || label.length > 60) return;
      let val = '';
      if (ctrl.tagName === 'SELECT') {
        const opt = ctrl.selectedOptions?.[0];
        val = opt ? opt.textContent.replace(/\s+/g, ' ').trim() : '';
        if (/^pilih\s/i.test(val)) val = '';
      } else {
        val = String(ctrl.value || '').trim();
      }
      if (val && !(label in fields)) {
        fields[label] = val;
      }
    });
    return fields;
  });

  return {
    source: 'SIA UMBY (live)',
    url: siaPage.url(),
    fetched_at: new Date().toISOString(),
    profil,
  };
}

module.exports = { gotoSia, scrapeSiaJadwal, scrapeSiaRiwayatStudi, scrapeSiaProfil };
