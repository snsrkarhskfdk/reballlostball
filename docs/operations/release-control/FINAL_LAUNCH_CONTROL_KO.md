# FINAL LAUNCH CONTROL — 리볼로스트볼

갱신: 2026-12-11 KST (FINAL CUTOVER 인수) · 담당: Claude Code (Codex 인계) · 기존 `CONTROL_KO.md`/`TASKS.json`/receipts 체계 승계 · 목표: 12-11 내부 출시 준비 완료

## 기준값

| 항목 | 값 | 근거 |
|---|---|---|
| 운영 배포 | `dpl_14XKhES381Da1nxPmSVJcLjkp8nB` READY, SHA `b87f396` (= `bfefb8a` + 결제 화면 TEST 안내), 12-10 13:48 (사용자 승인 "둘 다 진행") | Vercel API |
| 롤백 후보 | 직전 운영 `dpl_E2QbmWNpFtRkv2r7awyjEX7B2cVJ` (`bfefb8a`), 그 이전 `dpl_6VBFnUd9GyFTCoxsGdJRCVymCXmV` (`9f26f27`), `dpl_91vHecHpdYyzziPZDfxAYxS1VDsv` (main `684d72c`) | Vercel API |
| REVIEW 배포선 | `fix/pg-review-footer-business-info` `b87f396` = 현재 운영. 로컬 lint·테스트 115/115·build PASS | git |
| LIVE 후보 | PR #37 `d9b0020` (12-10 커밋 포함) 원격 Full QA·Data API grants success, P0 회귀 검사 포함 | GitHub CI |
| 운영 DB 함수 | `claim_payment_cancellation_v1` def md5 `f6cbbc98…` (P0 수정본). 12-10 재검증 `stranger=42501 guest_hash=22023 admin=22023` | `evidence/verify_cancel_authorization_probe.sql` |
| Supabase PROD | `qbftalhhyfcndanrcwpy` ACTIVE_HEALTHY, 도쿄, PostgreSQL 17.6, DB 76 MB | SQL |
| Supabase TEST | `aohziyemqxfhpbbqpicx` INACTIVE | MCP |
| 운영 데이터 | 주문 8 = 기존 7 (paid 2·canceled 1·payment_failed 4, 전부 2026-08/09 TEST) + 12-10 승인 TEST 주문 2건: `RB-234424BDCAAF4B38A25A26FB`(15:00 확인 payment_failed/expired, 예약 해제), `RB-3D1DE3D46F34425D96E3EF05`(캡처용, 예약 15:42 만료). 회원 4 | 읽기 전용 SQL |
| 자원 | RAM free 13.4% (13:50, 브라우저 전) → 11.6% (Space 종료 후). 기존 ego에 탭 1개만 썼고 새 고부하 작업 없음, Docker 미기동 | /proc/meminfo |

## 2단계 출시 기준

| 단계 | 통과 조건 | 상태 |
|---|---|---|
| **REVIEW READY** (PG 심사) | 접속, 사업자정보·푸터, 상품, 배송·반품 정책, **TEST 결제창이 열림**, 고객이 TEST 결제를 실제 구매로 오인하지 않는 안내 | **충족 12-10 13:54** (`receipts/R08_20261210_review_test_window.json`) |
| **LIVE READY** (정식 판매) | R07 백업 + 격리 복원 PASS, 미적용 migration 8건 적용 + 권한 probe, 최종 QA, PG 승인·결제수단 확정, 사용자가 LIVE 키 입력, 실결제 1건 + 환불(별도 승인), `reviewNotice` 제거 | NOT_RUN |

- 심사 단계는 REVIEW 배포선(운영 라인 + 안내 문구)으로 운영한다. LIVE 후보의 `public-config.mjs` LIVE 키 강제(`live_ck_`)는 그대로 두며, 정식 판매 단계의 fail-closed 검증을 유지한다. 그래서 D-04는 코드 변경 없이 닫는다.
- LIVE 키 전환 전의 모든 운영 결제는 TEST다. 이 기간의 주문은 발송·정산하지 않으며 재고·매출 집계에 넣지 않는다. 화면 안내 문구가 같은 내용을 고객에게 표시한다(`b87f396`).

## GATE 상태

| GATE | 상태 | 요약 |
|---|---|---|
| A PG 심사 | **PASS (REVIEW READY)** | 접속·상품·정책·푸터·TEST 안내·TEST 결제창 열림 확인. 화면 캡처 8장 `evidence/R08_review_screens_20261210/` (내장 브라우저) |
| B 기술 | **PASS (백업·복원 + migration 8건 적용)** | R07 백업·격리 복원 PASS(응용 데이터 범위, 확장 객체 미검증) + 12-10 승인으로 migration 8건 운영 적용·검증 완료(함수 해시 = repo, 권한 probe `42501/22023/22023`, 행 수 불변, cron 정상). 영수증 `receipts/MIGRATION_APPLY_20261210.json`. 남은 위험: 운영 Edge Function 배포본 일치 미확인 |
| C 운영 | NOT_RUN | LIVE READY 조건 |
| D 라이브 | NOT_RUN | PG 승인 대기 (12-09 17:24 심사 재개 요청, 3영업일 내 메일) |

### GATE A 세부

- PASS 운영 접속: `https://reballlostball.com/` 200, Vercel icn1.
- PASS 사업자 정보 값: 코드 `businessProfile` = DB `store_profile`(`verified_from_toss_2026-08-26`) 일치. 주소는 사업자등록증과 대조 필요(과거 메모의 송내동 300-12 지번 표기와 동일 장소인지 사용자 확인).
- PASS 푸터 표시의무: 12-10 운영 렌더 DOM에서 상호·대표·사업자번호·통신판매업 신고번호·주소·고객센터·이메일·호스팅 제공자 확인. 캡처 `02_footer_business_info.jpg`.
- PASS 판매 상품: 9개 그룹, 재고 있는 옵션 6개(15,000~33,000원), 썸네일 누락 0.
- PASS 배송·반품 값: 기본 3,500원, 50,000원 이상 무료, 도서산간 +2,000원, 단순변심 7일·왕복 7,000원, 하자 30일 판매자 부담.
- **PASS TEST 결제창 (12-10 13:54)**: 운영 비회원 주문 `RB-234424BDCAAF4B38A25A26FB`(브리지스톤 A 10구 1개 ₩15,000 + 배송 ₩3,500, 배송값은 TEST 표시 합성값). `토스 결제하기` → `payment-gateway-sandbox.tosspayments.com/pc` 결제창 iframe(650×650)이 열리고 client key 접두사 `test_ck_`, 결제 토큰 발급, 화면 문구 `상품명 브리지스톤 로스트볼`·`결제 금액 18,500원`·`실제 결제가 안되는 테스트입니다`. 카드 선택·승인·환불은 하지 않았다. 주문서·주문 화면 모두 `테스트 결제 안내` 표시. 근거 `receipts/R08_20261210_review_test_window.json`.
- 미확인(P2) 상품 기준 충돌: 브랜드혼합·일반브랜드 100구 옵션 등급이 DB상 A/B(지시서 원칙 A/A-). 둘 다 재고 0이라 구매 불가. 변경하지 않음.

## 결함

| ID | 등급 | 내용 | 상태 |
|---|---|---|---|
| D-01 | **P0** | 운영 `claim_payment_cancellation_v1` 권한식 NULL 버그 | **CLOSED 12-09 18:20**, 12-10 재검증 동일. 수정 전 본문은 `evidence/forensic_vulnerable_…_DO_NOT_APPLY.sql`(포렌식 전용, 재적용 금지). 장애 대응은 `evidence/emergency_disable_payment_cancellation.sql`(service_role EXECUTE 회수 → 사이트 취소 중지, Toss 콘솔 수동 처리). 새 DB 회귀 검사는 `scripts/test-data-api-grants.mjs`. 이력 대응은 `evidence/MIGRATION_LEDGER_PROD_20261210.md` |
| D-02 | P1 | 푸터 표시의무 누락 | **CLOSED 12-09 18:21**. 12-10 렌더 DOM 확인 |
| D-03 | P1(의심) | 운영 TEST 결제창 미검증 | **CLOSED 12-10 13:54**: 결제창 열림 확인(위 GATE A) |
| D-04 | P1 | 후보가 운영 빌드에 `live_ck_` 강제 | **CLOSED(결정) 12-10**: 심사는 REVIEW 배포선, 후보 강제 조건 유지 |
| D-05 | P2 | 회원가입 메일 429 복구 미해결(R07 승계) | 미착수 |
| D-06 | P2 | TEST 도쿄 리전 `API_KEY_ACCESS_DENIED`, 운영 LIVE 대사 미검증(R07 승계) | LIVE 키 후 |
| D-07 | P1 | 운영 결제 화면에 TEST 안내가 없어 실제 구매로 오인 가능 | **CLOSED 12-10 13:48**: `b87f396` 운영 배포, 주문서·주문 화면 표시 확인 |

## R07 백업·복원 (Docker 없는 경로, 12-10 준비)

- 도구: PostgreSQL 17 공식 Windows 바이너리 zip(postgresql.org Windows 다운로드 페이지가 안내하는 EDB 배포). `postgresql-17.12-1-windows-x64-binaries.zip`, 386,263,884 bytes, `https://get.enterprisedb.com/postgresql/`. 서버 17.6과 같은 메이저 버전이다. 스크립트는 `pg_dump.exe`의 Authenticode 서명이 Valid인지와 17.x인지 확인한다.
- `tools/R07_backup_export.ps1`: 사용자 본인의 PowerShell에서 실행한다. 숨김 입력으로 비밀번호를 받아 해당 프로세스 환경에만 두고, 종료 시 지운다. 세션 풀러 `aws-1-ap-northeast-1.pooler.supabase.com:5432`(12-10 비밀번호 없이 호스트만 확인) + SSL을 쓴다. pg_dump 스냅샷은 읽기 전용이다. 출력은 C: NTFS의 EFS 암호화 + 현재 사용자 전용 ACL 폴더 `%USERPROFILE%\REBALL_R07_BACKUP`(D: exFAT 불가)이며, 영수증에는 비밀이 없는 집계(행 수·sha256·크기)만 남는다.
- `tools/R07_restore_verify.ps1`: 같은 암호화 폴더 안에 임시 클러스터(127.0.0.1:55432, 1회용 무작위 비밀번호)를 만들어 복원한다. 행 수 대조 + P0 함수 md5(`f6cbbc98…`)를 확인한 뒤 클러스터를 삭제한다. pg_cron·pg_net·vault가 없어 예약 작업·외부 호출은 실행되지 않는다. 해당 객체의 복원 오류 수는 숨기지 않고 영수증에 기록한다.
- **12-10 실행 결과**: 이 PC에서 PowerShell이 응답하지 않아 위 ps1 대신 같은 단계를 cmd·bash로 실행했다(pg_dump → 임시 클러스터 복원). 백업 `reball_prod_20261210T115153Z.dump` 3,182,238 bytes, sha256 `ef1e67f6…37e4e4`, 74 테이블 데이터, EFS 암호화·본인 전용 폴더. 복원 후 orders 9 / payments 9 / profiles 4 / auth.users 4 / product_variants 72가 운영과 일치하고 P0 함수 md5 `f6cbbc98…`도 일치했다. pg_restore 오류 11건은 전부 pg_cron·pg_net·supabase_vault 부재 때문이며, cron 작업 정의·vault 비밀·Storage 객체·실제 Supabase 프로젝트로의 복원은 검증하지 않았다. 영수증: `receipts/R07_20261210_backup_export.json`, `receipts/R07_20261210_restore_verify.json`.
- 판정: GATE B 백업·복원 = **PASS(응용 데이터 범위)**, 확장 객체는 미검증으로 남긴다.

## 증거 승계

R01~R06 TEST 증거는 승계(LIVE 아님). `c3c1318` 원격 CI PASS는 승계하며 재실행하지 않는다. 12-09 운영 변경은 사용자 승인("둘 다 진행") 2건뿐이다: DB 함수 1개 교체, 프런트 재배포. 12-10 운영 변경은 사용자 승인("둘 다 진행") 2건이다: `b87f396` 프런트 배포, 비회원 TEST 주문 1건(사이트 정상 경로로 생성, 결제 없음). 그 밖의 운영 접근은 읽기 전용 SQL이다.

## 사용자 개입 대기

1. ~~승인 필요 — REVIEW 마무리~~ 12-10 완료(배포 + TEST 결제창). TEST 주문 `RB-234424BDCAAF4B38A25A26FB`는 발송·정산하지 않는다.
2. ~~R07 (사용자 직접)~~ 12-10 완료: 사용자는 DB 비밀번호 재설정·입력만 했고 백업·복원은 Claude가 실행했다. 두 영수증은 위 R07 절 참조. 이후 백업 폴더 안의 `.dump`는 사용자 본인 PC에만 둔다.
3. (선택) TEST 결제 **승인**까지 확인하려면 Supabase 대시보드 → Reballlostball → Edge Functions → Secrets에서 `TOSS_SECRET_KEY`/`TOSS_PAYMENTS_SECRET_KEY`의 digest가 TEST 프로젝트(`aohziyem…`, 11-28 재발급 키 보관)의 같은 이름 비밀 digest와 같은지 확인한다. TEST 프로젝트가 일시중지 상태라 보이지 않으면 확인을 건너뛴다. 다르면 같은 MID `reballzgfl`의 TEST 키 세트를 사용자가 직접 입력한다. 결제창 열림에는 필요 없다.

## 다음 실행 (Claude)

- 두 번째 TEST 주문 `RB-3D1DE3D46F34425D96E3EF05`도 예약 해제(expired:1) 확인 완료(12-10 21:4x KST).
- migration 8건 적용 완료(12-10 승인, 오류 0). 두 번째 이후 변경은 아직 없다.
- **다음**: ① 확인 완료(`evidence/EDGE_FRONTEND_PARITY_20261210.md`): 운영 Edge 18개는 09-08 이전 코드, 운영 프런트는 `b87f396`으로 모두 후보(PR #37)가 아니다. 후보의 Edge·프런트 수정 배포 여부와 구 Edge + 새 DB 함수 호환 시험(TEST 결제 1건)은 사용자 결정 대기. ② 레거시 광범위 테이블 권한(anon 포함) 정리는 소비자 감사 후 별도 승인 과제. ③ LIVE READY 잔여 조건: PG 승인, LIVE 키(사용자 입력), 최종 QA, 실결제 1건 + 환불(별도 승인), `reviewNotice` 제거.
- PG 승인 메일 수신 시: LIVE READY 조건으로 넘어간다(LIVE 키는 사용자 입력, `reviewNotice` 제거).

## FINAL CUTOVER (12-11 인수, 새 버전 번호 없음)

인수 근거: GPT 독립 검수(PR #37 코멘트 7596376992), PR #41, 프리플라이트 SQL. SQL 첨부 파일은 이 PC에서 찾지 못했다. 코멘트에 적힌 결과만 반영했고, 필요하면 같은 항목을 읽기 전용으로 다시 측정한다.

**A 반품 정책 — 코드 통합 완료, 배포는 승인 대기**
- PR #41의 두 커밋을 후보에 통합했다: `85234b0`(=539f4e1), `d0d7a89`(=e058d43). 정확 SHA `d0d7a89`의 Full QA 진행 중, Data API grants는 통과.
- 실제 반품 접수 확인: DB의 `return_requests` 삽입 정책에는 기간 제한이 없다(법정 기간을 줄이지 않음). 고객 화면의 반품 접수 버튼은 서버 미구현이고, LIVE 후보에서는 제거된다. 실제 접수 경로는 고객센터(전화·이메일)다.
- 약관 제6조·마이페이지·고객센터·챗봇은 모두 `shippingPolicy` 한 곳에서 문구를 읽는다. 따라서 `content.mjs` 수정이 전부 반영된다. 상품 상세는 단순변심 7일 안내만 있고 하자 기간 문구는 없다.
- **12-11 사용자 승인("네, 배포")으로 REVIEW 운영에 `e058d43`을 배포했다**: `dpl_DYvsT1qPu6mfkwaTrEiZ8vEinDBd`(READY, reballlostball.com·www 연결). 실제 사이트에서 새 문구 존재·구 문구 부재·TEST 결제 표시 확인. 롤백 대상 `dpl_14XKhES381Da1nxPmSVJcLjkp8nB`. 영수증 `receipts/DEPLOY_REVIEW_RETURN_POLICY_20261211.json`. 토스 결제창 재시험은 하지 않았다.

**B TEST 주문 격리 — 가맹점 확인 대기**
- 운영 9건 전부 비회원, 미발송, `toss_mid` 전부 비어 있음: 결제완료 2건(합계 73,500원, 09-01·09-04), 취소·환불 완료 1건(36,500원), 결제실패·만료 6건. 주문·결제 테이블에 TEST/LIVE 구분 컬럼이 없고, 후보의 관리자 조회도 구분 없이 상태만 본다.
- 키 형식으로 TEST를 판정하지 않는다. 토스 가맹점 TEST/LIVE 거래내역과 대조해 확인된 주문만 격리 대상으로 삼는다.
- 격리 코드·데이터 구조 변경은 대조 결과가 나온 뒤에 만든다. 기록 삭제, 허위 취소·환불, 임의 재고 증가는 하지 않는다. 재고는 판매자 승인 후 한 번만 대조한다.

**C Edge 통합 — 격리 환경 선결**
- 운영 Edge 17개 번들이 후보와 다르다(GPT 확인, 본 세션 payment-cancel 소스 대조와 일치). `site`, `site-header-test`는 소비자 감사 전 삭제 금지.
- TEST Supabase `aohziyemqxfhpbbqpicx`는 INACTIVE. 조직 플랜이 무료이고 현재 활성 프로젝트가 2개(Reballlostball, SL자재 메시지센터)라, 복원하려면 다른 프로젝트 일시정지 또는 유료 전환이 필요할 가능성이 크다. 비용·계정 변경이므로 승인 요청으로 분리했다. 운영 DB 리전은 ap-northeast-1(도쿄)이다.

**D 결제 재조정 · E 데이터 안전성 — 미검증 범위 유지**
- 빈 큐에서 cron이 성공한 것은 provider 연동 성공이 아니다. 서울 리전 호출과 실제 응답 리전, provider 응답은 승인된 TEST 환경에서만 검증한다.
- migration 8건 이후의 최신 백업, EFS 복구 수단, cron·Vault·Edge 설정 복구 절차, 확장 객체 복원 오류 11건은 미검증으로 남긴다. 새 백업은 DB 비밀번호 재입력이 필요하다.

### 자율 진행 기록 (12-11, GPT 코멘트 7608977055 지침 반영)
- 사전점검 SQL(`evidence/REBALL_LIVE_PREFLIGHT_20261211.sql`)을 운영에서 읽기 전용 실행(`receipts/PREFLIGHT_RUN_20261211.json`): RPC 일치·RLS·예약·정산 대기열 **PASS**, 기존 주문 검토·storage는 MANUAL_GATE, **정산 크론 리전은 BLOCKED**(명령에 ap-northeast-2 없음). 이 실행은 기준 측정이며 전환 직전 재실행이 필요하다.
- 서울 리전 후보: `supabase/migrations/20261211000000_payment_reconcile_seoul_region.sql`(헤더 `x-region: ap-northeast-2` 추가, 운영 미적용) + 테스트 4건 통과 + `check:sql` 통과. 적용해도 VERIFY_RUNTIME이며, 응답 헤더 `x-sb-edge-region`을 승인된 TEST에서 관측하기 전에는 PASS가 아니다.
- 정산 감시: `tools/RECONCILE_MONITOR.sql`(대기열 적체·오류·정체 락·크론 호출 200). 운영 실행 결과 4항목 OK(대기 0, 30분 내 호출 15/15, 모두 200). 빈 대기열이라 토스 호출 성공의 증거는 아니다.
- 이관·복원 비교 도구: `tools/PROD_FINGERPRINT.sql`, `tools/compare_fingerprint.mjs`, 기준 `receipts/PROD_FINGERPRINT_BASELINE_20261211.json`. 복원 범위(확장 11건 오류 = pg_cron/pg_net/vault)와 재생성 절차는 `CUTOVER_AND_ROLLBACK_PLAN_20261211_KO.md` 6절.
- 판매자 매뉴얼 초안: `HANDOVER_MANUAL_KO.md`(화면 캡처·환불 버튼명·TEST 표시 위치는 확인 예정).
- STEP 1(TEST/LIVE 격리) 코드: Opus 서브에이전트가 작업 중. 결과는 `evidence/TEST_LIVE_ISOLATION_20261211.md`에 기록되며, 검토 후 반영한다. 실제 주문 분류·운영 migration 적용은 하지 않았다.

### 사용자 개입 대기 (한 번에 모음)
1. ~~승인 — REVIEW 재배포~~ 12-11 완료.
2. **확인** — 토스 가맹점 콘솔에서 운영 주문 9건의 TEST/LIVE 거래내역 확인(주문번호·금액 대조).
3. **결정** — 12-11 사용자 답: SL자재 메시지센터는 멈출 수 없다. 남은 선택은 **Supabase 유료(Pro) 전환**이다. 공식 문서 기준 Pro는 월 $25(컴퓨트 크레딧 $10 포함), 프로젝트 추가 월 약 $10 → 현재 조직을 Pro로 올리면 운영+SL자재+TEST 3개 약 **$45/월**, client가 운영·청구를 맡으면 운영 DB와 TEST를 client Pro 조직에 함께 두는 안(**약 $35/월**). TEST만 따로 옮기는 안은 12-11 폐기(운영과 같은 조직이어야 함). client 상의 후 선택(보류 중). 비용 안·이관 절차·중단 조건은 `MIGRATE_PROD_DB_ORG_PLAN_20261211_KO.md`. 무료 플랜 운영 DB는 자동 백업이 없어 LIVE 전 Pro 전환이 사실상 필요하다. 결제 카드 등록은 사용자가 직접 한다.
4. **입력** — 새 DB 백업용 Database 비밀번호(이전과 같은 방식, 채팅에 적지 않음).
5. **외부** — PG 승인과 결제수단 확인, 이후 LIVE 키 직접 입력, 실결제·취소·환불 승인. 판매자 등록·주소는 사용자가 이미 처리했다고 12-11 진술(사업자 정보 값은 토스 확인 값과 일치 확인 완료, 주소 지번/도로명 표기 대조 1건만 남은 항목으로 유지).
6. **상의 중(보류)** — Supabase 비용안: client와 확인 후 선택. 운영 DB와 TEST는 같은 조직에 둔다.

전환·롤백 상세: `CUTOVER_AND_ROLLBACK_PLAN_20261211_KO.md`. 운영 상태 스냅샷: `receipts/PROD_STATE_SNAPSHOT_20261211.json`.
12-11 읽기 전용 확인: 정산 크론이 새 DB에서 Edge를 호출해 200을 받음(대기열 0). 토스 호출·서울 리전 경로는 미증명.
