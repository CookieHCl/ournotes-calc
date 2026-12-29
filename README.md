# Our Notes 격주 아레나 15규칙 계산기 (PWA)

BanG Dream! Our Notes 격주 아레나의 **현재 규칙 속성만 자동 추출**해 **5밴드 × 3규칙(JUST / COMBO / LUCK) = 15개 규칙**의 최적 덱을 병렬로 고속 계산하는 정적 PWA입니다.

- **엔진**: [Haneoka](https://haneoka.org) 최신 공식 WASM 엔진(`team-engine.wasm`) 및 마스터 데이터를 실행 시 자동 로드합니다.
- **계정 연동**: Haneoka 공식 API 토큰(`team:read`, `team:write`)으로 보유 카드·스냅·계정 보너스를 양방향 상시 동기화합니다.
- **배포**: GitHub Pages 정적 호스팅 + PWA (오프라인 캐시 및 홈 화면 설치 지원)

## 주요 기능

1. **5밴드 × 3규칙 = 15개 규칙 일괄 병렬 계산**
   - 현재 격주 아레나 규칙에서 **속성(`ALL` / `RED` / `BLUE` / `GREEN` / `YELLOW` / `PURPLE`)만 자동 추출**
   - 각 밴드 **EXPERT 전곡 · 다곡 공용 덱** 고정 (패시브)
   - 기기 CPU 코어 수에 맞춰 최대 **15개 Web Worker**로 15개 규칙을 동시 계산 + IndexedDB 채보/결과 영구 캐시
2. **규칙별 100% 독립 세부 설정**
   - 총점 최대화 / 격주 구간 우선 / **대전 시뮬레이션(3단계 상대 & 커스텀 상대)**
   - **JUST 판정 범위 스냅 수**: 보유 스냅 중 해당 밴드 보너스(SSR +300%/+200%, SR +200%/+100%)와 상시 유지 조건(Rank 5 풀돌)을 자동 반영해 상위 N장의 실제 `+%`와 `±ms`를 실시간 표시 및 적용
   - 시작 COMBO BONUS 최소치, 격주 스킬 멤버 최소 인원, 리더/필수/제외/바인딩 제약, 후보 수 `k` (플레이 판정 All Perfect 및 랜덤 샘플링 자동은 Haneoka 기본값 고정)
3. **바뀐 덱 하이라이트 & 변경 비교**
   - 세부 조건 변경, Haneoka 동기화, 직접 카드 수정, 속성 변경 등으로 재계산 시 이전 덱과 달라진 규칙을 강조 표시하고 교체된 슬롯 및 점수 증감을 비교

## 로컬 개발 & 빌드 (`nub`)

```bash
nub install
nub run dev      # 로컬 개발 서버
nub run build    # TypeScript 검사 + Vite PWA 프로덕션 빌드 (dist/)
```

## 크레딧

Team-building algorithm & data from [Haneoka](https://haneoka.org).
