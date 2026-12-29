# Our Notes 격주 아레나 15규칙 계산기 (PWA)

BanG Dream! Our Notes 격주 아레나의 **현재 규칙 속성만 자동 추출**해 **5밴드 × 3규칙(JUST / COMBO / LUCK) = 15개 규칙**의 최적 덱을 병렬로 고속 계산하는 정적 PWA입니다.

- **계산 엔진 & 게임 데이터**: [Haneoka](https://haneoka.org) 최신 공식 WASM 엔진(`team-engine.wasm`) 및 마스터·채보 데이터를 실행 시 실시간 로드합니다. 신곡·신카드·시즌 변경 시 재배포 없이 자동 반영됩니다.
- **카드함 양방향 동기화**: Haneoka API 토큰으로 보유 멤버·스냅·계정 보너스를 양방향 상시 동기화합니다.
- **PC ↔ 폰 설정·결과 클라우드 동기화**: 본인 소유의 **Private GitHub 저장소 1개**에 15개 규칙 세부 설정과 계산된 15개 덱 결과를 자동 동기화합니다. (백엔드 서버 0원 · 100% Private)

---

## 주요 기능

1. **5밴드 × 3규칙 = 15개 규칙 일괄 병렬 계산**
   - 현재 격주 아레나 규칙에서 **속성(`ALL` / `RED` / `BLUE` / `GREEN` / `YELLOW` / `PURPLE`)만 자동 추출**
   - **리더 정중앙 배치** (`[좌1, 좌2, 리더, 우1, 우2]`)
   - 각 밴드 **EXPERT 전곡 · 다곡 공용 덱 · All Perfect · 자동 샘플링** 패시브 고정
   - 최대 **15개 Web Worker** 병렬 실행 + IndexedDB 채보/결과 영구 캐시 + 변경된 규칙만 선택 재계산
2. **규칙별 100% 독립 세부 설정**
   - 총점 최대화 / 격주 구간 우선 / 대전 시뮬레이션(3단계 상대 & 커스텀 상대)
   - **JUST 판정 범위 스냅 수**: 보유 스냅의 밴드 보너스(SSR +300%/+200%, SR +200%/+100%)와 모드별 조건(`상시 유지 = Rank 5 풀돌만`, `일부 구간 = 보유 전체`)을 자동 계산해 스냅 수 선택 시 실제 `+%`와 `±ms`를 실시간 표시
   - COMBO 최소 보너스, 미션 멤버 최소 인원, 리더/필수/제외/바인딩 제약, 미확인 스탯 처리(기본 최소치 `min`), 후보 수 `k`
3. **바뀐 덱 하이라이트 & 변경 비교**
   - 조건 변경 / Haneoka 동기화 / 카드 직접 수정 / 속성 변경 후 재계산 시 달라진 덱에 하이라이트와 점수 증감·교체 슬롯 비교 제공

---

## 처음부터 끝까지 세팅 가이드

이 문서만 따라 하시면 **GitHub Pages 배포 → Haneoka 계정 연동 → PC ↔ 폰 자동 동기화 → 모바일 PWA 설치**까지 한 번에 끝낼 수 있습니다.

### 1단계: GitHub Pages로 앱 배포하기

1. 이 저장소(`ournotes-calc`)를 GitHub에 `main` 브랜치로 푸시합니다.
2. GitHub 저장소 페이지 상단 **Settings** → 왼쪽 메뉴 **Pages**로 이동합니다.
3. **Build and deployment** → **Source**를 **`GitHub Actions`**로 선택합니다.
4. 잠시 후 `.github/workflows/deploy.yml`이 자동 실행되며, 완료되면 아래 주소로 접속할 수 있습니다.
   - `https://<본인 GitHub 아이디>.github.io/ournotes-calc/`
   - *(저장소 이름이 `ournotes-calc`가 아니라면 [vite.config.ts](./vite.config.ts)의 `base` 경로를 `/<저장소이름>/`으로 맞춰주세요.)*

---

### 2단계: Haneoka API 토큰 연동 (보유 카드·스냅 양방향 동기화)

Haneoka에 등록한 카드함·스냅·계정 보너스를 그대로 가져오고, 우리 앱에서 수정한 내용도 Haneoka에 자동 반영하기 위한 설정입니다.

1. [haneoka.org](https://haneoka.org)에 로그인합니다.
2. 계정 설정(프로필/설정) → **API Tokens (API 토큰)** 메뉴로 이동해 새 토큰을 발급합니다.
   - 권한(Scope): **`team:read`** (읽기) + **`team:write`** (쓰기) 둘 다 체크
   - 발급된 토큰(`hnk_...`)은 창을 닫으면 다시 보이지 않으므로 바로 복사해 둡니다.
3. 우리 앱 상단 **`내 카드함 / 동기화`** 탭을 엽니다.
4. **`Haneoka API 토큰 양방향 상시 동기화`** 입력칸에 복사한 `hnk_...` 토큰을 붙여넣고 **`Haneoka에서 가져오기`**를 누릅니다.
5. 상단에 `Rev #숫자` 배지가 뜨면 연동 완료입니다.
   - 이후 탭을 다시 열 때마다 Haneoka 변경분을 자동 Pull하고, 우리 앱에서 카드를 직접 수정하면 1.2초 뒤 자동 Push됩니다.

---

### 3단계: PC ↔ 폰 자동 동기화 세팅 (Private GitHub 저장소)

PC에서 설정한 **15개 규칙 세부 설정**과 **계산해둔 15개 덱 결과**를 폰에서도 그대로 보고 수정하기 위한 설정입니다.  
**100% Private 저장소**를 사용하므로 토큰이 없는 외부인은 절대 접근할 수 없으며, 서버 비용도 0원입니다.

#### 3-1. 데이터 전용 Private 저장소 만들기
1. GitHub 우측 상단 **`+` → New repository**를 클릭합니다.
2. 아래처럼 설정하고 **Create repository**를 누릅니다.
   - **Repository name**: `ournotes-calc-data` *(원하는 이름으로 가능)*
   - **Visibility**: 반드시 **`Private`** 선택 ⚠️
   - **Add a README file**: 체크 권장 *(기본 `main` 브랜치를 자동 생성해 줍니다)*

#### 3-2. 최소 권한 GitHub 토큰(Fine-grained PAT) 발급하기
> 일반(Classic) 토큰 대신 **딱 `ournotes-calc-data` 1개 저장소만 접근 가능한 Fine-grained 토큰**을 발급하면 훨씬 안전합니다.

1. GitHub 우측 상단 프로필 아이콘 → **Settings** → 왼쪽 맨 아래 **Developer settings** 클릭
2. **Personal access tokens** → **Fine-grained tokens** → **Generate new token** 클릭
3. 아래 항목만 설정합니다:
   - **Token name**: `ournotes-calc-sync` (자유 입력)
   - **Expiration**: 원하는 기간 선택 (예: `90 days` 또는 `Custom` / 최대 1년; 만료 시 재발급 후 토큰만 교체)
   - **Repository access**: **`Only select repositories`** 선택 → 드롭다운에서 방금 만든 **`ournotes-calc-data`**만 선택
   - **Permissions** → **Repository permissions** 펼치기 → **`Contents`** 항목을 **`Read and write`**로 변경 *(나머지 권한은 전부 `No access` 유지)*
4. 맨 아래 **Generate token** 클릭 → 발급된 `github_pat_...` 토큰을 복사합니다.

#### 3-3. PC와 폰 앱에 입력하기
1. 앱 상단 **`내 카드함 / 동기화`** 탭 → **`PC ↔ 폰 클라우드 동기화 (Private GitHub 저장소)`** 패널로 이동합니다.
2. 아래 두 칸을 입력합니다:
   - **저장소**: `<본인아이디>/ournotes-calc-data` (예: `CookieHCl/ournotes-calc-data`)
   - **토큰**: 방금 복사한 `github_pat_...`
3. **`연결 확인`** 버튼을 눌러 초록색 **`Private 확인됨`** 배지가 뜨는지 확인합니다.
4. 처음 세팅한 기기(보통 PC)에서 **`지금 올리기`**를 한 번 누르면 저장소에 `sync-intl.json`(일본 서버는 `sync-jp.json`) 파일이 자동 생성됩니다.
5. 폰에서도 같은 저장소 이름과 토큰을 입력하고 **`가져오기`**를 누르면 끝입니다!

#### 동기화 동작 방식 & 보안
- **자동 Push**: 15개 규칙 설정 변경, 계산 완료, 변경 하이라이트 확인 시 자동으로 Private 저장소에 저장됩니다.
- **자동 Pull**: 앱을 열거나 다른 앱에서 돌아올 때(포커스 복귀) 최신 설정과 PC에서 계산해둔 15개 덱 결과를 자동으로 가져옵니다.
  - 덕분에 **PC에서 15규칙을 빠르게 계산해 두면 폰에서는 계산을 다시 돌리지 않고도 결과를 바로 확인**할 수 있습니다.
- **충돌 방지**: 규칙별 수정 시각(`updatedAt`) 기준으로 병합하며, 동시 수정 충돌(`409`) 발생 시 자동 재병합 후 저장합니다.
- **토큰 보안**: `Haneoka 토큰`과 `GitHub 토큰`은 각 기기의 브라우저 `localStorage`에만 보관되며, **Private 저장소(`sync-*.json`)에는 절대 업로드되지 않습니다.**

---

### 4단계: 모바일 앱(PWA)으로 설치하기

- **Android (Chrome)**: 배포된 사이트 접속 → 우측 상단 `⋮` 메뉴 → **`앱 설치`** 또는 **`홈 화면에 추가`**
- **iOS (Safari)**: 배포된 사이트 접속 → 하단 공유 버튼(`□↑`) → **`홈 화면에 추가`**

---

## 로컬 개발 & 빌드 (`nub`)

```bash
nub install
nub run dev      # 로컬 개발 서버 실행
nub run build    # TypeScript 검사 + Vite PWA 프로덕션 빌드 (dist/)
```

---

## 크레딧

Team-building algorithm & data from [Haneoka](https://haneoka.org).
