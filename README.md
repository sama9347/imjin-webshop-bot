# 임진왜란: 조선의 반격 웹샵 일일 자동화 봇 (`imjin-webshop-bot`)

PC가 꺼져 있어도 **매일 오전 10:00(KST)** 에 GitHub Actions 클라우드에서 조이시티 임진왜란 웹샵에 접속해:
1. **오늘의 무료 선물** 자동 수령 (미수령 시 수령 / 이미 수령 시 마이페이지 구매내역 확인)
2. 전체 카테고리의 **유료 과금 패키지** 수집 (유료 결제 버튼은 절대 클릭하지 않음)
3. Google Apps Script 웹 앱을 통해 구글 시트 **`현질 가치`** 탭에 신규 패키지만 자동 등록 (`단가 기준표` 매핑 + 수식 보존)

> ⚠️ **보안 주의**: 반드시 **Private(비공개) GitHub 저장소**에 올려 사용하세요. 로그인 세션(`storage_state.json`, `storage_state.b64.txt`)은 `.gitignore`에 포함되어 있으며 오직 **GitHub Secrets**에만 저장합니다.

---

## 최초 1회 설정 가이드 (약 5분)

### 1단계. Private GitHub 저장소 생성 및 푸시
1. GitHub에서 새 저장소를 생성할 때 Visibility를 반드시 **Private** 으로 선택합니다 (예: `sama9347/imjin-webshop-bot`).
2. 로컬 폴더에서 아래 명령으로 푸시합니다:
   ```powershell
   cd c:\Users\Raphael\antigravity\imjin-webshop-bot
   git remote add origin https://github.com/sama9347/imjin-webshop-bot.git
   git push -u origin main
   ```

---

### 2단계. 구글 시트 Apps Script 웹 앱 배포
1. 대상 구글 시트(`현질 가치` / `단가 기준표` 시트)를 열고 상단 메뉴 **`확장 프로그램 → Apps Script`** 클릭
2. 편집기 `Code.gs` 내용을 모두 지우고 이 저장소의 `apps-script/Code.gs` 전체 내용을 붙여넣은 뒤 저장(`Ctrl+S`)
3. 좌측 톱니바퀴(**프로젝트 설정**) → 하단 **스크립트 속성** → **스크립트 속성 추가**:
   - 속성: `API_SECRET`
   - 값: 임의의 긴 비밀번호 문자열 (예: `imjin_bot_2026_secret_...` — 나중에 `APPS_SCRIPT_SECRET`에 동일하게 입력)
4. 상단 함수 선택에서 `testConfig` 선택 후 **실행** → Google 권한 승인
5. 우측 상단 **배포 → 새 배포** → 톱니바퀴에서 **웹 앱** 선택:
   - **다음 사용자 권한으로 실행**: `나`
   - **액세스 권한이 있는 사용자**: `모든 사용자`
6. **배포** 클릭 후 발급되는 **웹 앱 URL**(`https://script.google.com/macros/s/.../exec`) 복사

---

### 3단계. 로컬 PC에서 Google 로그인 세션 추출 (1회)
Google 로그인은 클라우드 서버에서 차단되므로, 내 PC Chrome에서 1회 로그인해 세션 쿠키만 추출합니다.
```powershell
cd c:\Users\Raphael\antigravity\imjin-webshop-bot
npm run capture-session
```
1. 자동으로 열리는 브라우저 창에서 **`로그인` → Google 로그인** 완료
2. 상점에 캐릭터 정보(예: `Lv.75 핑듀`)가 뜨면 스크립트가 자동으로 `storage_state.json`과 `storage_state.b64.txt`를 생성하고 창을 닫습니다.
3. (선택) 실제 시트에 쓰지 않고 수집만 테스트해 보려면:
   ```powershell
   npm run dry-run
   ```

---

### 4단계. GitHub Secrets 3개 등록 및 테스트 실행
Private 저장소 → **Settings → Secrets and variables → Actions → New repository secret**에서 아래 3개를 등록합니다.

| Secret 이름 | 넣을 값 |
|---|---|
| `JOYCITY_STORAGE_STATE_B64` | 3단계에서 생성된 `storage_state.b64.txt` 파일 전체 내용 |
| `APPS_SCRIPT_URL` | 2단계에서 발급받은 Apps Script 웹 앱 URL (`.../exec`) |
| `APPS_SCRIPT_SECRET` | 2단계 `API_SECRET`에 입력한 비밀 문자열 |

> 등록이 끝나면 보안상 로컬의 `storage_state.b64.txt` 파일은 삭제하셔도 됩니다.

이제 GitHub 저장소 **Actions** 탭 → **Daily Joycity Webshop Automation** → **Run workflow**를 눌러 즉시 1회 테스트해 보세요!

---

## 세션 만료 시 갱신 방법 (30초)
세션 쿠키가 만료되면 GitHub Actions 실행이 `NEEDS_LOGIN` 오류로 실패하면서 **GitHub 등록 이메일로 알림 메일**이 발송됩니다. 그때 아래만 다시 하시면 됩니다.
1. `npm run capture-session` 실행 후 브라우저에서 Google 로그인
2. 새로 생성된 `storage_state.b64.txt` 내용을 GitHub Secret **`JOYCITY_STORAGE_STATE_B64`** 에 덮어쓰기(Update)
