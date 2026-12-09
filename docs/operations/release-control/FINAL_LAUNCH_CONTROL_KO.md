# FINAL LAUNCH CONTROL — 리볼로스트볼

갱신: 2026-12-09 18:04 KST · 담당: Claude Code (Codex 인계) · 기존 `CONTROL_KO.md`/`TASKS.json`/receipts 체계 승계

## 기준값 (2026-12-09 실측)

| 항목 | 값 | 근거 |
|---|---|---|
| 운영 배포 | `dpl_6VBFnUd9GyFTCoxsGdJRCVymCXmV` READY, SHA `9f26f27` (PR #40 브랜치) | Vercel API |
| 롤백 후보 | `dpl_91vHecHpdYyzziPZDfxAYxS1VDsv` (main `684d72c`) | Vercel API |
| 후보 SHA | `49266be` (PR #37, `961ebb9` + 푸터 수정) | git push |
| 운영 핫픽스 후보 | `bfefb8a` 브랜치 `fix/pg-review-footer-business-info` (= `9f26f27` + 푸터 수정) | git push |
| Supabase PROD | `qbftalhhyfcndanrcwpy` ACTIVE_HEALTHY, 도쿄 | MCP |
| Supabase TEST | `aohziyemqxfhpbbqpicx` INACTIVE | MCP |
| 운영 데이터 | 주문 7 (paid 2·canceled 1·payment_failed 4, 전부 2026-08/09 TEST), 회원 4 | 읽기 전용 SQL |
| 자원 | RAM 31.3GB 중 가용 4.0GB(12.7%) → **15% 미만: 서브에이전트·ego 브라우저·Docker 미기동** | PowerShell |
| 활성 브라우저 Space / 테스트 워커 | 0 / 0 (node --test 단일 실행 후 종료) | — |

## GATE 상태

| GATE | 상태 | 요약 |
|---|---|---|
| A PG 심사 | **FAIL→수정 후보 준비** | 접속·상품·정책 PASS, 푸터 표시의무 수정 후보 대기, TEST 결제창 미검증 |
| B 기술 | BLOCKED | 백업·격리복원 미실행(DB 비밀번호·RAM), P0 1건 |
| C 운영 | NOT_RUN | 후보는 운영 빌드에 LIVE client key를 요구 → PG 승인 전 배포 불가 |
| D 라이브 | NOT_RUN | PG 승인 대기 (12-09 17:24 심사 재개 요청, 3영업일 내 메일) |

### GATE A 세부 (운영 `9f26f27`)

- PASS 운영 접속: `https://reballlostball.com/` 200, Vercel icn1.
- PASS 사업자 정보 값: 코드 `businessProfile` = DB `store_profile`(`verified_from_toss_2026-08-26`) 일치. 주소는 사업자등록증과 대조 필요(과거 메모의 송내동 300-12 지번 표기와 동일 장소인지 사용자 확인).
- **FAIL(P1) 푸터 표시의무**: 푸터에 상호·통신판매업 신고번호·호스팅 제공자 없음(`/business`에만 있음). 수정 `bfefb8a`(운영 기준)·`49266be`(후보), 테스트 115/115·322/322 PASS, lint·build PASS. **운영 미반영**.
- PASS 판매 상품: 9개 그룹, 재고 있는 옵션 6개(브리지스톤·스릭슨·테일러메이드·타이틀리스트, 15,000~33,000원), 썸네일 누락 0.
- PASS 배송·반품 값: 기본 3,500원, 50,000원 이상 무료, 도서산간 +2,000원, 단순변심 7일·왕복 7,000원, 하자 30일 판매자 부담.
- **NOT_RUN(P1 의심) TEST 결제창**: HTML client key 비어 있음. 결제창 키는 `prepare-payment`가 운영 Edge 비밀 `TOSS_PAYMENTS_CLIENT_KEY`에서 반환. 운영은 9월 TEST 결제 이력이 있고, 상점의 기존 TEST 키 쌍은 11-28 삭제됨(R06). 운영 비밀이 삭제된 키를 가리키면 결제창·승인 실패. 최근 24시간 결제 함수 호출 0건.
- 미확인(P2) 상품 기준 충돌: 브랜드혼합·일반브랜드 100구 옵션 등급이 DB상 A/B(지시서 원칙 A/A-). 둘 다 재고 0이라 구매 불가, 가격 40,000/35,000원은 지시서와 일치. 변경하지 않음.

## 결함

| ID | 등급 | 내용 | 상태 |
|---|---|---|---|
| D-01 | **P0** | 운영 `claim_payment_cancellation_v1`(md5 `7d324189…`) 권한식 NULL 버그: 로그인 회원이 비회원 주문번호로 취소 가능. 수정 migration `20260911002000` 운영 미적용 | 운영 DB 변경 승인 필요 |
| D-02 | P1 | 푸터 표시의무 누락 | 수정 완료, 운영 배포 승인 필요 |
| D-03 | P1(의심) | 운영 TEST 결제창 키 유효성 미확인 | 비밀 digest 확인 + 필요 시 키 재입력(사용자) |
| D-04 | P1 | 후보 `public-config.mjs`가 운영 빌드에 `live_ck_` 강제 → 심사 기간 TEST 결제창 운영 불가 | 배포 전략 결정 필요 |
| D-05 | P2 | 회원가입 메일 429 복구 미해결(R07 승계) | 미착수 |
| D-06 | P2 | TEST 도쿄 리전 `API_KEY_ACCESS_DENIED`, 운영 LIVE 대사 미검증(R07 승계) | LIVE 키 후 |

## 증거 승계

R01~R06 TEST 증거는 승계(LIVE 아님). R07 백업·복원은 미실행 그대로(`R07_20261128_approved_backup_preflight.json`). 이번 실측은 위 표의 API·SQL 조회이며 운영 데이터·설정 변경 0.

## 사용자 개입 대기

1. D-01 운영 DB 함수 교체 승인 (롤백: `20260711055444_production_commerce_security.sql` 본문).
2. D-02 운영 배포 승인: `bfefb8a`를 Production으로 배포, 롤백은 `dpl_6VBF…` 재승격.
3. D-03 운영 Edge 비밀의 Toss TEST 키 확인·교체(비밀값 입력은 사용자) + 운영 TEST 결제 1건(생성 후 취소) 승인.
4. R07: 운영 DB 비밀번호를 로컬 보안 입력창에 직접 입력 (RAM 확보 후 Docker 기동).
5. RAM 15% 이상 확보(사용하지 않는 Chrome 창 정리 등) — ego 브라우저 화면 검증 선행 조건.

## 다음 실행

- RAM ≥ 15% → ego Space 조회(`listTaskSpaces`) 후 기존 리볼 Space 재사용, 운영 홈·푸터·상품·장바구니·주문서 화면 증거.
- 승인 2 → 기존 배포 경로(브랜치 배포 후 Production 승격) 확인 후 실행, 운영 URL에서 푸터 문자열 재확인.
- 승인 1 → migration 본문만 적용, md5 재측정.
