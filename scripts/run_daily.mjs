import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { chromium } from 'playwright';

const WEBSHOP_URL = 'https://webshop.joycity.com/ko/imjin';
const MYPAGE_URL = 'https://webshop.joycity.com/ko/imjin/mypage';
const ARTIFACTS_DIR = path.resolve(process.cwd(), 'artifacts');

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const NO_CLAIM = args.has('--no-claim') || process.env.SKIP_CLAIM === 'true';

function ensureArtifactsDir() {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
}

function loadStorageState() {
  const b64 = process.env.JOYCITY_STORAGE_STATE_B64?.trim();
  if (b64) {
    try {
      const decoded = b64.startsWith('gz:')
        ? zlib.gunzipSync(Buffer.from(b64.slice(3), 'base64')).toString('utf8')
        : Buffer.from(b64, 'base64').toString('utf8');
      const parsed = JSON.parse(decoded);
      if (!parsed || !Array.isArray(parsed.cookies)) {
        throw new Error('cookies array missing');
      }
      console.log('[auth] JOYCITY_STORAGE_STATE_B64 환경변수에서 세션 로드 완료');
      return parsed;
    } catch (err) {
      throw new Error(`JOYCITY_STORAGE_STATE_B64 디코딩/파싱 실패: ${err.message}`);
    }
  }

  const localPath = path.resolve(process.cwd(), 'storage_state.json');
  if (fs.existsSync(localPath)) {
    const parsed = JSON.parse(fs.readFileSync(localPath, 'utf8'));
    console.log('[auth] 로컬 storage_state.json에서 세션 로드 완료');
    return parsed;
  }

  throw new Error(
    '세션 파일이 없습니다. JOYCITY_STORAGE_STATE_B64 환경변수 또는 로컬 storage_state.json이 필요합니다.',
  );
}

const USD_TO_KRW = {
  '0.99': 1500,
  '1.99': 3000,
  '3.79': 6000,
  '3.99': 6000,
  '5.99': 9900,
  '6.19': 9900,
  '7.49': 12000,
  '14.99': 24000,
  '21.99': 36000,
  '36.99': 60000,
  '73.99': 120000,
  '74.99': 120000,
};

function getTodayKstDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function isDailyShopPackage(tab, category, name) {
  return [tab, category, name].some((v) => String(v || '').includes('일일'));
}

function parseKrw(text) {
  if (!text) return 0;
  if (text.includes('무료')) return 0;
  if (text.includes('₩') || text.includes('원')) {
    const digits = text.replace(/[^\d]/g, '');
    return digits ? Number.parseInt(digits, 10) : 0;
  }
  const usdMatch = text.match(/(\d+(?:\.\d{1,2})?)/);
  if (usdMatch && (text.includes('$') || /USD/i.test(text) || /\d+\.\d{2}/.test(text))) {
    const usd = Number.parseFloat(usdMatch[1]);
    const key = usd.toFixed(2);
    if (USD_TO_KRW[key] !== undefined) {
      return USD_TO_KRW[key];
    }
    const approx = Math.round((usd * 1600) / 100) * 100;
    console.warn(`[warn] 미등록 USD 가격 변환: "${text}" -> ₩${approx.toLocaleString()}`);
    return approx;
  }
  const digits = text.replace(/[^\d]/g, '');
  return digits ? Number.parseInt(digits, 10) : 0;
}

function parseQty(text) {
  if (!text) return 1;
  const digits = text.replace(/[^\d]/g, '');
  return digits ? Number.parseInt(digits, 10) : 1;
}

function getTodayDateStrings() {
  const now = new Date();
  const fmt = (tz) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
    const y = get('year');
    const m = get('month');
    const d = get('day');
    return [`${y}. ${m}. ${d}`, `${y}.${m}.${d}`, `${y}-${m}-${d}`];
  };
  return Array.from(new Set([...fmt('Asia/Seoul'), ...fmt('UTC')]));
}

async function waitForShopReady(page) {
  await page.waitForFunction(
    () => {
      const hasCard = document.querySelectorAll('h3.item_name').length > 0;
      const hasTab = document.querySelectorAll('div.scroll-category button[data-tab-kind]').length > 0;
      const hasSkeleton = document.querySelectorAll('div.animate-pulse').length > 0;
      return hasCard || (hasTab && !hasSkeleton);
    },
    null,
    { timeout: 30000 },
  );
  await page.waitForTimeout(800);
}

async function checkLoggedIn(page) {
  const loginBtn = page.getByRole('button', { name: '로그인', exact: true });
  if (await loginBtn.isVisible().catch(() => false)) {
    return { loggedIn: false, character: null };
  }

  const badge = page.locator('header div.hidden.md\\:flex.cursor-pointer').first();
  const couponBtn = page.locator('button[aria-label="쿠폰"]').first();
  const badgeVisible = await badge.isVisible().catch(() => false);
  const couponVisible = await couponBtn.isVisible().catch(() => false);

  if (!badgeVisible && !couponVisible) {
    return { loggedIn: false, character: null };
  }

  let character = null;
  if (badgeVisible) {
    const raw = (await badge.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    character = raw || null;
  }
  return { loggedIn: true, character };
}

async function closeMainModal(page) {
  const modal = page.locator('div.bss-modal-panel');
  if (!(await modal.isVisible().catch(() => false))) return;

  const closeBtn = modal.locator('div.bss-drag-zone button').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click().catch(() => {});
  } else {
    await page.keyboard.press('Escape').catch(() => {});
  }
  await modal.waitFor({ state: 'hidden', timeout: 5000 }).catch(async () => {
    await page.keyboard.press('Escape').catch(() => {});
    await modal.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  });
}

async function closeDetailSubModal(page) {
  const panel = page.locator('div.item-detail-panel');
  if (!(await panel.isVisible().catch(() => false))) return;

  const closeBtn = panel.locator('button').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click().catch(() => {});
  } else {
    await page.keyboard.press('Escape').catch(() => {});
  }
  await panel.waitFor({ state: 'hidden', timeout: 5000 }).catch(async () => {
    await page.keyboard.press('Escape').catch(() => {});
    await panel.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  });
}

async function extractItemsFromOpenModal(page, modal) {
  let detailItems = [];
  const detailTrigger = modal.locator('button[aria-label="included items detail"]').first();
  if (await detailTrigger.isVisible().catch(() => false)) {
    await detailTrigger.click();
    const detailPanel = page.locator('div.item-detail-panel');
    await detailPanel.waitFor({ state: 'visible', timeout: 8000 });

    const countText = (await detailPanel.locator('p.tabular-nums').first().innerText().catch(() => '')).trim();
    const countMatch = countText.match(/\/\s*(\d+)/);
    const expectedCount = countMatch ? Number.parseInt(countMatch[1], 10) : 1;

    await page
      .waitForFunction(
        (minCount) => {
          const panel = document.querySelector('div.item-detail-panel');
          if (!panel) return false;
          const slides = panel.querySelectorAll(
            'swiper-container.item-detail-swiper swiper-slide.item-detail-slide',
          );
          if (slides.length < minCount) return false;
          return Array.from(slides).some((el) => (el.querySelector('dl dt')?.textContent || '').trim().length > 0);
        },
        expectedCount,
        { timeout: 3000 },
      )
      .catch(() => {});
    await page.waitForTimeout(300);

    const slides = detailPanel.locator(
      'swiper-container.item-detail-swiper swiper-slide.item-detail-slide',
    );
    const slideCount = await slides.count();

    for (let i = 0; i < slideCount; i++) {
      const slide = slides.nth(i);
      const slideData = await slide.evaluate((el) => {
        const text = (el.textContent || '').trim();
        const isGuildGift =
          text.includes('상단 선물') || !!el.querySelector('p.text-\\[\\#EA741B\\]');
        const name = (el.querySelector('dl dt')?.textContent || '').trim();
        const qtyText = (el.querySelector('dl dd.composition-ea-qty')?.textContent || '').trim();
        return { isGuildGift, name, qtyText };
      });

      if (slideData.isGuildGift || !slideData.name) continue;
      detailItems.push({
        name: slideData.name,
        qty: parseQty(slideData.qtyText),
      });
    }

    await closeDetailSubModal(page);
  }

  // Fallback / cross-check: swiper preview strip
  const previewSlides = modal.locator('swiper-container.item_swiper swiper-slide');
  const previewCount = await previewSlides.count();
  const fallbackItems = [];
  for (let i = 0; i < previewCount; i++) {
    const slide = previewSlides.nth(i);
    const data = await slide.evaluate((el) => {
      if (el.querySelector('.guild-gift-icon-frame')) return null;
      const alt = (el.querySelector('img')?.getAttribute('alt') || '').trim();
      const qtyText = (el.querySelector('span.composition-package-qty')?.textContent || '').trim();
      return alt ? { name: alt, qtyText } : null;
    });
    if (data) {
      fallbackItems.push({
        name: data.name,
        qty: parseQty(data.qtyText),
      });
    }
  }
  return detailItems.length >= fallbackItems.length ? detailItems : fallbackItems;
}

async function handleDailyFreeGift(page) {
  if (NO_CLAIM) {
    return { status: 'skipped_no_claim', detail: '--no-claim 옵션으로 무료 선물 수령 생략', items: [] };
  }

  const freeTab = page
    .locator('div.scroll-category button[data-tab-kind]')
    .filter({ hasText: '무료' })
    .first();

  if (await freeTab.isVisible().catch(() => false)) {
    await freeTab.click();
    await page.waitForTimeout(500);
  }

  const freeTitle = page.locator('h3.item_name', { hasText: '오늘의 무료 선물' }).first();
  if (await freeTitle.isVisible().catch(() => false)) {
    await freeTitle.click();
    const modal = page.locator('div.bss-modal-panel');
    await modal.waitFor({ state: 'visible', timeout: 10000 });

    const modalText = await modal.innerText();
    const priceText = await modal
      .locator('span.text-\\[\\#DC3C00\\]')
      .first()
      .innerText()
      .catch(() => modalText);

    // CRITICAL SAFETY CHECK: never click CTA on a priced item
    if (!priceText.includes('무료') || priceText.includes('₩')) {
      await closeMainModal(page);
      throw new Error(`무료 선물 안전 검증 실패 (가격 텍스트: ${priceText.trim()})`);
    }

    const items = await extractItemsFromOpenModal(page, modal);
    const claimBtn = modal.getByRole('button', { name: '수령하기' }).first();
    if (!(await claimBtn.isVisible().catch(() => false))) {
      await closeMainModal(page);
      return { status: 'unavailable', detail: '수령하기 버튼 미노출', items };
    }

    await claimBtn.click();
    await page.waitForTimeout(1500);

    const loginRequired = await page
      .getByText('로그인 후 이용하실 수 있습니다')
      .isVisible()
      .catch(() => false);
    if (loginRequired) {
      ensureArtifactsDir();
      await page.screenshot({ path: path.join(ARTIFACTS_DIR, 'needs_login.png'), fullPage: true });
      throw new Error(
        'NEEDS_LOGIN: 수령하기 클릭 시 로그인 필요 팝업이 표시되었습니다. 세션을 갱신해 주세요.',
      );
    }

    const confirmBtn = page.getByRole('button', { name: '확인' }).first();
    if (await confirmBtn.isVisible().catch(() => false)) {
      await confirmBtn.click().catch(() => {});
      await page.waitForTimeout(500);
    }

    await closeMainModal(page);
    return {
      status: 'claimed',
      detail: '오늘의 무료 선물 수령 완료',
      items,
    };
  }

  // Not visible on shop -> check mypage purchase history for today's claim
  console.log('[free-gift] 상점에 무료 선물 카드가 없어 마이페이지 구매내역에서 확인합니다.');
  await page.goto(MYPAGE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('table tbody tr', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);

  const todayPrefixes = getTodayDateStrings();
  const rows = await page.locator('table tbody tr').evaluateAll((trs) =>
    trs.map((tr) => {
      const tds = Array.from(tr.querySelectorAll('td')).map((td) =>
        (td.innerText || '').replace(/\s+/g, ' ').trim(),
      );
      return tds;
    }),
  );

  const matched = rows.find((cols) => {
    const joined = cols.join(' | ');
    const isFreeGift = joined.includes('오늘의 무료 선물') && joined.includes('무료');
    const isToday = todayPrefixes.some((p) => joined.includes(p));
    return isFreeGift && isToday;
  });

  await page.goto(WEBSHOP_URL, { waitUntil: 'domcontentloaded' });
  await waitForShopReady(page);

  if (matched) {
    return {
      status: 'already_claimed',
      detail: `이미 수령 완료 (${matched[0] || ''} / ${matched[5] || ''} / ${matched[7] || '지급 완료'})`,
      items: [],
    };
  }

  return {
    status: 'not_visible',
    detail: '상점 목록 및 금일 구매내역에서 오늘의 무료 선물이 확인되지 않았습니다.',
    items: [],
  };
}

async function collectAllPaidPackages(page, todayKst) {
  const tabMeta = await page.locator('div.scroll-category button[data-tab-kind]').evaluateAll((btns) =>
    btns.map((btn) => ({
      tabKind: btn.getAttribute('data-tab-kind') || '',
      label: (btn.textContent || '').replace(/\s+/g, ' ').trim(),
    })),
  );

  // Visit specific tabs first so category labels stay accurate, then '전체' (tabKind === '0') last
  const orderedTabs = [
    ...tabMeta.filter((t) => t.tabKind !== '0' && t.tabKind !== '-1' && !t.label.includes('무료')),
    ...tabMeta.filter((t) => t.tabKind === '0'),
  ];

  const seen = new Map();

  for (const tab of orderedTabs) {
    const tabBtn = page.locator(`div.scroll-category button[data-tab-kind="${tab.tabKind}"]`).first();
    if (!(await tabBtn.isVisible().catch(() => false))) continue;

    await tabBtn.click();
    await page.waitForTimeout(700);

    const cards = page.locator('div.product-card-no-img-drag');
    const cardCount = await cards.count();

    for (let i = 0; i < cardCount; i++) {
      const card = cards.nth(i);
      const cardName = (
        await card.locator('h3.item_name').first().innerText().catch(() => '')
      )
        .replace(/\s+/g, ' ')
        .trim();
      const cardPriceText = (
        await card.locator('div[role="button"]').first().innerText().catch(() => '')
      )
        .replace(/\s+/g, ' ')
        .trim();

      const prePrice = parseKrw(cardPriceText);
      if (!cardName || prePrice <= 0) continue;

      const preIsDaily = isDailyShopPackage(tab.label, tab.label, cardName);
      const preDatedName =
        preIsDaily && !/^\[\d{4}-\d{2}-\d{2}\]\s*/.test(cardName)
          ? `[${todayKst}] ${cardName}`
          : cardName;
      if (seen.has(`${preDatedName}__${prePrice}`)) continue;

      // Open info modal by clicking product title (NEVER price/buy button)
      await card.locator('h3.item_name').first().click();
      const modal = page.locator('div.bss-modal-panel');
      await modal.waitFor({ state: 'visible', timeout: 10000 });
      await page.waitForTimeout(300);

      const modalName = (await modal.locator('h4').first().innerText().catch(() => cardName))
        .replace(/\s+/g, ' ')
        .trim();
      const modalPriceText = (
        await modal.locator('span.text-\\[\\#DC3C00\\]').first().innerText().catch(() => cardPriceText)
      )
        .replace(/\s+/g, ' ')
        .trim();
      const modalBadge = (
        await modal
          .locator('.purchase-modal__scroll span.border-\\[\\#D85A30\\]')
          .first()
          .innerText()
          .catch(() => '')
      )
        .replace(/\s+/g, ' ')
        .trim();

      const priceKrw = parseKrw(modalPriceText) || prePrice;
      let category = modalBadge || tab.label;
      if (category === '전체' && modalName.startsWith('[') && modalName.includes(']')) {
        category = modalName.slice(1, modalName.indexOf(']')).trim() || '전체';
      }

      const isDailyShop = isDailyShopPackage(tab.label, category, modalName);
      const finalName =
        isDailyShop && !/^\[\d{4}-\d{2}-\d{2}\]\s*/.test(modalName)
          ? `[${todayKst}] ${modalName}`
          : modalName;
      const finalKey = `${finalName}__${priceKrw}`;

      if (priceKrw > 0 && !seen.has(finalKey)) {
        const items = await extractItemsFromOpenModal(page, modal);
        seen.set(finalKey, {
          tab: tab.label,
          category,
          name: finalName,
          priceKrw,
          isDailyShop,
          items,
        });
      }

      await closeMainModal(page);
      await page.waitForTimeout(200);
    }
  }

  return Array.from(seen.values());
}

async function postToAppsScript(payload) {
  const url = process.env.APPS_SCRIPT_URL?.trim();
  const secret = process.env.APPS_SCRIPT_SECRET?.trim();
  if (!url || !secret) {
    throw new Error('APPS_SCRIPT_URL 또는 APPS_SCRIPT_SECRET 환경변수가 설정되지 않았습니다.');
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'follow',
    body: JSON.stringify({ secret, ...payload }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Apps Script HTTP ${res.status}: ${text.slice(0, 300)}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Apps Script 응답 JSON 파싱 실패: ${text.slice(0, 300)}`);
  }

  if (!data.ok) {
    throw new Error(`Apps Script 오류: ${data.error || JSON.stringify(data)}`);
  }

  return data;
}

function writeSummary(payload, sheetResult) {
  const lines = [
    '## 조이시티 임진왜란 웹샵 일일 자동화 결과',
    '',
    `- **실행 시각**: ${payload.runAtIso}`,
    `- **계정**: ${payload.character || '확인됨'}`,
    `- **오늘의 무료 선물**: \`${payload.dailyFreeGift.status}\` — ${payload.dailyFreeGift.detail}`,
    `- **수집된 유료 패키지 수**: ${payload.packages.length}개`,
    '',
  ];

  if (sheetResult) {
    lines.push(
      `### 구글 시트 '현질 가치' 반영 결과`,
      `- 신규 등록: **${sheetResult.added?.length || 0}건** / 중복 건너뜀: **${sheetResult.skipped?.length || 0}건** / 판매종료 처리: **${sheetResult.ended?.length || 0}건** / 판매재개: **${sheetResult.reopened?.length || 0}건**`,
      '',
    );

    if (sheetResult.ended?.length) {
      lines.push('#### 자동 판매종료 처리된 웹샵 패키지');
      for (const e of sheetResult.ended) {
        lines.push(`- ${e.name} (\`${e.range}\`)`);
      }
      lines.push('');
    }

    if (sheetResult.reopened?.length) {
      lines.push('#### 판매재개 처리된 웹샵 패키지');
      for (const r of sheetResult.reopened) {
        lines.push(`- ${r.name} (\`${r.range}\`)`);
      }
      lines.push('');
    }

    if (sheetResult.added?.length) {
      lines.push('| 패키지명 | 가격 | 거래소 가치 | 효율 | 시트 위치 |');
      lines.push('|---|---:|---:|---|---|');
      for (const a of sheetResult.added) {
        lines.push(
          `| ${a.name} | ₩${Number(a.priceKrw).toLocaleString()} | ${a.totalJade || '-'} (${a.totalOkju || '-'}) | ${a.efficiency || '-'} | \`${a.range}\` |`,
        );
      }
      lines.push('');
    }

    if (sheetResult.unmapped?.length) {
      lines.push('### 단가 기준표 미매핑 품목 (확인 필요)');
      for (const u of sheetResult.unmapped) {
        lines.push(`- ${u.packageName}: \`${u.itemName}\` (${u.qty}개)`);
      }
      lines.push('');
    }

    if (sheetResult.formulaErrors?.length) {
      lines.push(`> ⚠️ 수식 오류 감지: ${JSON.stringify(sheetResult.formulaErrors)}`);
    }
  }

  const md = lines.join('\n');
  console.log('\n' + md);

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(summaryPath, md + '\n', 'utf8');
  }
}

async function launchHeadlessBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch (err) {
    for (const channel of ['chrome', 'msedge']) {
      try {
        console.log(`[browser] 기본 Chromium 미설치로 시스템 ${channel} 채널 사용`);
        return await chromium.launch({ headless: true, channel });
      } catch {
        // Try next channel
      }
    }
    throw err;
  }
}

async function main() {
  const storageState = loadStorageState();
  const browser = await launchHeadlessBrowser();
  let page;

  try {
    const context = await browser.newContext({
      viewport: { width: 1365, height: 850 },
      locale: 'ko-KR',
      timezoneId: 'Asia/Seoul',
      storageState,
    });
    page = await context.newPage();

    await page.goto(WEBSHOP_URL, { waitUntil: 'domcontentloaded' });
    await waitForShopReady(page);

    const auth = await checkLoggedIn(page);
    if (!auth.loggedIn) {
      ensureArtifactsDir();
      await page.screenshot({ path: path.join(ARTIFACTS_DIR, 'needs_login.png'), fullPage: true });
      throw new Error(
        "NEEDS_LOGIN: 조이시티 웹샵 세션이 만료되었습니다. 로컬 PC에서 'npm run capture-session' 실행 후 GitHub Secret JOYCITY_STORAGE_STATE_B64를 갱신하세요.",
      );
    }

    console.log(`[auth] 로그인 확인 완료 (${auth.character || '계정 배지 확인'})`);

    const todayKst = getTodayKstDate();
    const dailyFreeGift = await handleDailyFreeGift(page);
    const packages = await collectAllPaidPackages(page, todayKst);

    const payload = {
      source: 'joycity-webshop-bot',
      runAtIso: new Date().toISOString(),
      todayKst,
      character: auth.character,
      dailyFreeGift,
      packages,
    };

    if (DRY_RUN) {
      console.log('[dry-run] Apps Script 전송 생략. 수집 결과:');
      console.log(JSON.stringify(payload, null, 2));
      writeSummary(payload, null);
      return;
    }

    const sheetResult = await postToAppsScript(payload);
    writeSummary(payload, sheetResult);

    if (sheetResult.formulaErrors?.length) {
      throw new Error(`시트 수식 오류 발견: ${JSON.stringify(sheetResult.formulaErrors)}`);
    }
  } catch (err) {
    if (page) {
      ensureArtifactsDir();
      await page
        .screenshot({ path: path.join(ARTIFACTS_DIR, 'error.png'), fullPage: true })
        .catch(() => {});
    }
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
