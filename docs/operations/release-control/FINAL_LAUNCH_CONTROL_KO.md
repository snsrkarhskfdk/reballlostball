# FINAL LAUNCH CONTROL — 리볼로스트볼

2026-12-11 KST · [PR #37](https://github.com/snsrkarhskfdk/reballlostball/pull/37) · [현재 SHA 검사](https://github.com/snsrkarhskfdk/reballlostball/pull/37/checks)

이 문서에서만 출시 상태를 갱신한다. [이전 판정](https://github.com/snsrkarhskfdk/reballlostball/blob/256b45b8106d8ee0dcbfce5a2c9821a317f72e1c/docs/operations/release-control/FINAL_LAUNCH_CONTROL_KO.md), TASKS, 영수증과 초기 격리 설계는 당시의 이력이다.

| 단계 | 판정 | 근거와 종료 조건 |
|---|---|---|
| REVIEW READY | 유지 | [운영](https://reballlostball.com/) `e058d43` READY. 반품 안내 배포, TEST 결제창 유지. 사업자 등록·주소 확인은 기존 처리 승계. PG 심사 재개 요청 완료, 승인 대기 |
| TECHNICALLY READY | 로컬 통과 · 격리 실증 대기 | 정확한 HEAD의 Full QA와 Data API grants 성공, 격리 배포·서울 리전·토스 TEST·복구 실증 필요 |
| PRODUCTION READY | 보류 | 새 백업, 기존 거래 대조, 운영 승인, DB·Edge·키·프런트의 동시 전환 필요 |
| LIVE COMMERCE | 미실행 | PG 승인, 결제수단 확정, LIVE 키 직접 입력, 별도 승인된 실결제·환불·재조정 대조 필요 |
| CLIENT HANDOVER | [매뉴얼](HANDOVER_MANUAL_KO.md) 완성 · 실습 대기 | 후보 관리자 화면 6장에 연습용 데이터만 사용했다. 판매자 권한 확인과 무거래 실습 후 인계한다 |

**판매 개시 금지.** 운영 P0/P1 잔여 0 판정은 보류한다. REVIEW와 TEST 결제창을 유지한다. SL자재와 다른 프로젝트에는 어떤 변경도 하지 않는다.

## 1. 운영 확인 범위

- [PR 코멘트](https://github.com/snsrkarhskfdk/reballlostball/pull/37#issuecomment-7608977055)에서 추출한 [사전점검 SQL](evidence/REBALL_LIVE_PREFLIGHT_20261211.sql)과 저장본이 일치했다. 운영에서 읽기 전용으로 재검사했다. 기존 RPC 6개 본문·권한, RLS, 활성 예약, 재조정 대기열 4개 항목 통과. 기존 주문 9건의 거래 환경과 Storage는 수동 확인 대상이다. [이전 결과](receipts/PREFLIGHT_RUN_20261211.json)도 보존한다.
- 운영 DB는 도쿄에서 동작하고 TEST는 중지 상태다. 기존 크론에는 서울 지정이 없다. 30분간 예약 작업 제출 15건 성공, 점검 시 대기·오류·정체된 임대 0건. 제출 성공이나 빈 큐의 200 응답만으로 토스 처리와 실제 리전을 판정할 수 없다.
- 기존 정산 인증수단 폐기·교체와 이전 스케줄 종료는 운영 승인 대상이다. 요청 대기열에 반복 사용 가능한 인증정보를 두지 않는다. 권한 메타데이터만 확인했다. 비밀값이나 실제 유출 여부는 확인하지 않았다.
- [기존 8건 적용 이력](receipts/MIGRATION_APPLY_20261210.json)을 유지한다. 12월 11일 후보 SQL 3건, 주문 분류, 재고 변경, 새 Edge와 프런트는 운영 미적용이다. [REVIEW 결제창](receipts/R08_20261210_review_test_window.json)은 이전 확인 기록이다. 새 주문을 만들지 않았다.
- Storage의 상품 미디어 버킷 설정과 정책 2개 지문이 로컬 재생 결과와 일치했다. 조회 시 저장 객체 0개, RLS 활성. 로컬 모의 권한으로 상품 담당자 접근과 비인가 등록 차단을 확인했다. 전환 직전에 수량과 실제 파일을 다시 대조한다.

## 2. 후보 검증과 증거

기준 `256b45b`와 통합 커밋 `7954c3f`에서 [Full QA](https://github.com/snsrkarhskfdk/reballlostball/actions/runs/48767027306)와 [Data API grants](https://github.com/snsrkarhskfdk/reballlostball/actions/runs/48767027308) 두 검사의 성공을 확인했다. 이후 미리보기의 운영 주소 자동 연결을 차단했다. 아래는 이번 후보의 로컬 결과다. 최신 원격 판정은 상단 PR 검사에서 SHA별로 확인한다.

| 검사 | 결과 | 범위 |
|---|---|---|
| 정적 검사 | 통과 | lint, build, test:release, check:legacy, SQL 28개 파일 411문장, Deno 17개 진입점 타입 검사 |
| 합성 테스트 | 통과 | 프런트 274, 백엔드 61, 계약 64, Deno 32. 각각 실패 0 |
| 빌드 환경 | 통과 | 쇼핑몰·관리자 HTML 2종에 로컬·설정 없는 미리보기·TEST·모의 운영·혼입 등 7개 조합 확인. 비운영 LIVE 키, 잘못된 프로젝트, 서버용 DB 키와 불완전한 설정 거부 |
| 브라우저 | 통과 | Chromium 작업자 1개, PC·모바일 E2E 85, 접근성 10. 실제 단말·토스 실증은 별도 |
| PostgreSQL 17.6 | 통과 | [격리 DB 검사](../../../scripts/test-data-api-grants.mjs) 72건. 전체 35개 파일을 파일명 순서로 별도 재생해 함수 59개 일치·직접 쓰기 충돌 0을 확인했다. 확장 서비스는 모의 구현이며 외부 호출은 없다 |
| Edge 계약 | 통과 | 51개 호출 지점의 인자와 DB RPC 36개 권한 확인. [운영 번들 지문](receipts/EDGE_ROLLBACK_20261211.json) 19개·파일 68개, 저장소 대응 17개와 공통 모듈 5개 대조. 진입점 15개, 의존성을 포함하면 17개 모두 변경됨. 원본 의존 파일을 함수별로 임시 재구성해 17개 지문과 오프라인 Deno 검사 통과. 영구 복구본·서버 복원 미완료 |
| 재조정 | 합성 통과 | 일회성 요청 동시 소비 2건 중 1건만 성공. 중복·만료·프로젝트·리전·키·주문 불일치, 임대 만료, 재시도 상한과 관리자 확인 경로 검사 |
| 복구·이관 | 도구 검사 통과 | R07 스크립트 정적 검사, 지문 비교와 ACL 변조 감지. Windows 실행·EFS 복호화·신규 백업·전체 복원은 미실행 |
| 호스팅 DB 재생 | 차단 정상 | [정적 검사](tools/check_hosted_test_replay.mjs) 자체 시험 14건 통과. 과거 크론과 새 허용 목록에 운영 목적지가 있다. 외부망과 크론을 격리하기 전 호스팅 환경에 일괄 재생하지 않는다 |

- 주문 생성과 환경 기록을 한 트랜잭션에서 처리한다. 기존 건은 적용 시 UNKNOWN으로 시작한다. UNKNOWN과 다른 환경은 결제 변경·재조정·출고에서 차단하고 운영 실매출·정산에는 LIVE만 포함한다. 과거 쓰기 함수 직접 호출, 테이블 직접 변경, 일반 API를 통한 분류도 차단한다. 관리자 화면에 환경을 표시한다.
- 회원·비회원 구매, 가격·재고·배송비, 주문 복구, 중복 승인·취소, 가상계좌 미입금 취소, 가입 이메일 429 복구, 반품 안내·요청, 관리자 권한·로그아웃·페이지 복원 시 개인정보 제거를 검사했다.
- PR 미해결 13개 스레드를 대조했다. 현재 위치 9개 중 P1은 결제 클라이언트·서버 키 검증, P2는 잘못된 주문 접근 종료, 본문 수신 시간 제한, 복구 키 보존, 검색·페이지 이동 경합과 실패 복구를 확인·보강했다. 이전 코드 위치 4개도 대조했다. GitHub 스레드 상태는 유지했다.

## 3. FINAL CUTOVER

1. [비용·계정 이관 계획](MIGRATE_PROD_DB_ORG_PLAN_20261211_KO.md)을 협의하고 격리 TEST 활성화 또는 대체 대상 승인을 받는다. 운영 데이터를 복사하지 않는다.
2. [전환·복원 절차](CUTOVER_AND_ROLLBACK_PLAN_20261211_KO.md)에 따라 격리 검증, EFS 복구 실습, 새 백업, 비공개 Edge 복구본 및 Storage 확인을 마친다. 판매자와 토스 양쪽 내역을 대조한다. 고객 정보와 비밀값은 채팅·외부 CI·Git에 남기지 않는다.
3. 승인된 시간에만 동결·전환한다. 적용 전에는 기존 사전점검, 적용 후 크론 활성화 전에는 [전환 검사](tools/VERIFY_CUTOVER.sql), 활성화 후에는 [재조정 감시](tools/RECONCILE_MONITOR.sql)를 사용한다. 실패·불명·누락은 중단 조건이다.
4. 실제 거래 확인과 판매자 실습까지 끝난 뒤 이 문서에 비식별 결과와 정확한 배포 SHA를 갱신한다. 재개 시 원격 HEAD와 실행 중인 CI를 확인하고 동일 검사를 중복 기동하지 않는다. 이전 미게시 변경은 최신 파일과 대조하고 강제로 덮어쓰지 않는다.
