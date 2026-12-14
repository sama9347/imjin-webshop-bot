import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { chromium } from 'playwright';

const WEBSHOP_URL = 'https://webshop.joycity.com/ko/imjin';
const TIMEOUT_MS = 5 * 60 * 1000;
const STORAGE_JSON_PATH = path.resolve(process.cwd(), 'storage_state.json');
const STORAGE_B64_PATH = path.resolve(process.cwd(), 'storage_state.b64.txt');
const FROM_EXISTING = process.argv.includes('--from-existing');

const JOYCITY_DOMAIN_RE = /(^|\.)(joycity\.com|joycityglobal\.com)$/i;
const JOYCITY_ORIGIN_RE = /^https?:\/\/([^/]+\.)?(joycity\.com|joycityglobal\.com)$/i;

function trimStorageState(state) {
  const cookies = (state.cookies || []).filter((c) => JOYCITY_DOMAIN_RE.test(c.domain || ''));
  const origins = (state.origins || [])
    .filter((o) => JOYCITY_ORIGIN_RE.test(o.origin || ''))
    .map((o) => ({
      origin: o.origin,
      localStorage: (o.localStorage || []).filter(
        (item) => item.name !== 'product' && String(item.value || '').length <= 4096,
      ),
    }));
  return { cookies, origins };
}

function encodeStorageState(trimmed) {
  const json = JSON.stringify(trimmed);
  return 'gz:' + zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 9 }).toString('base64');
}

function saveAndSummarize(trimmedState) {
  const b64 = encodeStorageState(trimmedState);
  fs.writeFileSync(STORAGE_JSON_PATH, JSON.stringify(trimmedState, null, 2), 'utf8');
  fs.writeFileSync(STORAGE_B64_PATH, b64, 'utf8');

  console.log('\n[완료] Joycity 전용 세션 압축 저장 성공 (민감 토큰 값은 출력하지 않습니다):');
  console.log(`- JSON 파일: ${STORAGE_JSON_PATH} (${fs.statSync(STORAGE_JSON_PATH).size.toLocaleString()} bytes)`);
  console.log(`- 압축 Secret 파일: ${STORAGE_B64_PATH} (${Buffer.byteLength(b64, 'utf8').toLocaleString()} bytes / GitHub 한도 49,152 bytes)`);
  console.log(`- 저장된 쿠키 수: ${trimmedState.cookies.length}개 / Origin 수: ${trimmedState.origins.length}개`);

  for (const c of trimmedState.cookies) {
    const exp =
      c.expires && c.expires > 0
        ? new Date(c.expires * 1000).toISOString()
        : 'Session (브라우저 종료 시 만료)';
    console.log(`  · ${c.domain} | ${c.name} | 만료: ${exp}`);
  }

  console.log('\n[다음 단계]');
  console.log('1) storage_state.b64.txt 파일 전체 내용을 복사해');
  console.log('   GitHub Private 저장소 Settings -> Secrets and variables -> Actions ->');
  console.log('   JOYCITY_STORAGE_STATE_B64 시크릿에 붙여넣으세요.');
  console.log('2) 등록 후 보안을 위해 storage_state.b64.txt 파일은 삭제하셔도 됩니다.');
}

async function launchInteractiveBrowser() {
  const commonOptions = {
    headless: false,
    viewport: { width: 1365, height: 850 },
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--disable-blink-features=AutomationControlled'],
  };

  for (const channel of ['chrome', 'msedge']) {
    try {
      const browser = await chromium.launch({ ...commonOptions, channel });
      console.log(`[info] 브라우저 실행 완료 (${channel})`);
      return browser;
    } catch {
      // Try next channel
    }
  }

  console.log('[info] 시스템 Chrome/Edge를 찾지 못해 Playwright Chromium으로 실행합니다.');
  return chromium.launch(commonOptions);
}

async function isLoggedIn(page) {
  try {
    const loginBtnVisible = await page
      .getByRole('button', { name: '로그인', exact: true })
      .isVisible()
      .catch(() => false);
    if (loginBtnVisible) return false;

    const badgeVisible = await page
      .locator('header div.hidden.md\\:flex.cursor-pointer')
      .first()
      .isVisible()
      .catch(() => false);
    const couponVisible = await page
      .locator('button[aria-label="쿠폰"]')
      .first()
      .isVisible()
      .catch(() => false);

    return badgeVisible || couponVisible;
  } catch {
    return false;
  }
}

async function main() {
  if (FROM_EXISTING) {
    if (!fs.existsSync(STORAGE_JSON_PATH)) {
      throw new Error(`기존 세션 파일이 없습니다: ${STORAGE_JSON_PATH}`);
    }
    const raw = JSON.parse(fs.readFileSync(STORAGE_JSON_PATH, 'utf8'));
    const trimmed = trimStorageState(raw);
    saveAndSummarize(trimmed);
    return;
  }

  console.log('============================================================');
  console.log('조이시티 임진왜란 웹샵 로그인 세션 추출 도구');
  console.log('1. 열리는 브라우저 창에서 [로그인] -> Google 로그인을 완료하세요.');
  console.log('2. 로그인 후 상점에 캐릭터명(예: Lv.75 핑듀)이 보일 때까지 기다려 주세요.');
  console.log('3. 브라우저 창을 직접 닫지 마세요! 완료되면 자동으로 저장 후 닫힙니다.');
  console.log('============================================================');

  const browser = await launchInteractiveBrowser();
  try {
    const context = await browser.newContext({
      viewport: { width: 1365, height: 850 },
      locale: 'ko-KR',
      timezoneId: 'Asia/Seoul',
    });
    const page = await context.newPage();
    await page.goto(WEBSHOP_URL, { waitUntil: 'domcontentloaded' });

    const deadline = Date.now() + TIMEOUT_MS;
    let authenticated = false;

    while (Date.now() < deadline) {
      if (await isLoggedIn(page)) {
        authenticated = true;
        break;
      }
      await page.waitForTimeout(1500);
    }

    if (!authenticated) {
      throw new Error('5분 이내에 로그인이 확인되지 않았습니다. 다시 시도해 주세요.');
    }

    console.log('[info] 로그인 확인됨! 쿠키 및 스토리지 동기화를 위해 3초 대기 중...');
    await page.waitForTimeout(3000);

    const rawState = await context.storageState();
    const trimmedState = trimStorageState(rawState);
    saveAndSummarize(trimmedState);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(`[error] ${err.message}`);
  process.exit(1);
});
