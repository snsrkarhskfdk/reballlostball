# 운영 DB migration 8건 적용 계획 (승인 요청용)

작성: 2026-12-10 (R07 백업·복원 통과 직후) · 대상: 운영 `qbftalhhyfcndanrcwpy` (PG 17.6) · 상태: **승인 대기 — 승인 전에는 운영 DB를 바꾸지 않는다**

## 1. 요청하는 승인 범위 (이것만)

- 아래 8개 파일을 **repo 번호 순서대로, 1개씩** MCP `apply_migration`으로 운영 DB에 적용한다(name = 파일 번호 뒤 이름).
- 하지 않는 것: `supabase db push`/`migration repair`, Edge Function·프런트 배포, 데이터 행 변경, 결제·환불 실행, LIVE 키 변경, 다른 migration 적용.
- 이상이 하나라도 생기면 즉시 멈추고 보고한다(5절). 승인은 이 8건에 한정되며 이후 작업으로 승계되지 않는다.

## 2. 사전 확인 결과 (12-10 읽기 전용 조회)

| 점검 | 결과 |
|---|---|
| 되돌릴 기준 백업 | 12-10 20:53 KST 백업 + 격리 복원 통과(`receipts/R07_20261210_*.json`). 이후 운영 데이터 변화 없음(orders 9) |
| 새로 만들 함수 2개 | 운영에 없음(`admin_order_notes_page_v1`, `admin_order_latest_payments_v1`) |
| 교체할 함수 4개 | 운영에 존재. EXECUTE 권한은 `postgres`, `service_role`뿐. `CREATE OR REPLACE`는 이 권한을 유지한다 |
| `consume_edge_rate_limit_v1`의 `ON CONFLICT (scope, key_hash)` | 대상 테이블에 `PRIMARY KEY (scope, key_hash)` 존재 → 문법·동작 성립 |
| 인덱스 3개 | 운영에 없음. `orders`는 9행이라 잠금 영향 무시 가능 |
| 권한 부여 대상 테이블 10개 | 모두 존재 |
| `order_status` enum | 새 로직이 쓰는 `shipping_ready/shipped/delivered/cancel_requested` 모두 존재 |
| 취소 함수 최종본(0914) vs 운영 현재본(P0 수정) | 차이는 `v_requires_refund_account`에 `coalesce(…, false)`를 씌운 3곳뿐. 권한 판정(`coalesce(v_allowed,false)`, `profile_id is not null`, `if not coalesce(v_allowed,false)`)은 동일 |
| CI 증거 | `d9b0020`: Data API grants(전체 migration 재생 + 최종 함수 42501/42501/22023 확인) success, Full QA success |
| cron | `reball-expire-order-reservations`, `reball-payment-reconciliation` 둘 다 존재(변경 대상 아님) |

한계: 운영에 **배포된 Edge Function 소스는 조회하지 못했다.** 교체되는 함수 4개는 시그니처·반환 형태가 같아 기존 호출과 호환된다고 판단하지만, 새 함수 2개는 후보 Edge 코드가 배포되기 전까지 호출되지 않는다.

## 3. 적용 순서와 영향

| # | 파일(이름) | 종류 | 효과 | 데이터 변경 | 되돌리기 |
|---|---|---|---|---|---|
| 1 | 20260909061000 admin_order_notes_per_order | 새 함수 | 주문별 관리자 메모 최신 N건 조회(service_role 전용) | 없음 | `drop function public.admin_order_notes_page_v1(uuid[],integer)` |
| 2 | 20260909210500 admin_latest_payment_per_order | 새 함수 | 주문별 최신 결제 1건 조회(service_role 전용) | 없음 | `drop function public.admin_order_latest_payments_v1(uuid[])` |
| 3 | 20260909211500 orders_pagination_indexes | 인덱스 3개 | 최신순 목록 조회 속도 | 없음 | `drop index` 3개 |
| 4 | 20260911000000 edge_rate_limit_insert_race | 함수 교체 | 속도 제한 첫 요청 동시 충돌(23505→HTTP 409) 방지 | 없음(호출 시에만 제한 행 기록) | 적용 전 정의로 복원(4절 0단계 저장본) |
| 5 | 20260911001000 guest_token_rotation_settled_states | 함수 교체 | 비회원 결제 복구 시 `shipping_ready/shipped/delivered`에서도 토큰 회전 | 없음 | 적용 전 정의로 복원 |
| 6 | 20260911003000 finalize_confirmation_after_fulfilment | 함수 교체 | 출고 진행 후 도착한 결제 확정을 실패로 처리하지 않음 | 없음 | 적용 전 정의로 복원 |
| 7 | 20260914000000 payment_cancel_refund_account_null | 함수 교체(P0 함수) | 결제수단 NULL일 때 환불계좌 검증 오판 수정. P0 가드 유지 | 없음 | 적용 전 정의(= 현재 P0 수정본)로 복원. **취약한 과거 본문(`forensic_…DO_NOT_APPLY.sql`)으로 되돌리지 않는다** |
| 8 | 20261021164650 explicit_data_api_grants | 권한 부여 | 고객: 문의·반품 SELECT/INSERT, 기기 SELECT. service_role: 10개 테이블 SELECT. anon/PUBLIC 부여·RLS 변경 없음 | 없음 | 적용 전 ACL 기록과 비교해 이번에 새로 생긴 권한만 `revoke` |

모든 migration은 DDL/권한/함수 정의뿐이며 `INSERT/UPDATE/DELETE`가 없다. 기대하는 운영 영향: 현재 주문은 TEST/만료 9건뿐이라 진행 중 결제가 없고, 사이트 동작은 달라지지 않는다.

## 4. 단계별 절차

**0단계(적용 직전, 읽기 전용)**
1. `orders/payments/order_events` 행 수와 6개 함수의 `pg_get_functiondef` md5·ACL, 권한 대상 10개 테이블의 ACL을 기록한다(기준값. `evidence/MIGRATION_APPLY_20261210_PRE.json`에 저장, 비밀 없음).
2. 4개 교체 함수의 정의 전문을 `evidence/MIGRATION_APPLY_20261210_PRE_FUNCTIONS.sql`로 저장한다(되돌리기 원본. 12-10 백업에도 포함돼 있음).
3. 진행 중인 결제(`payment_ready`+예약 유효, `payment_auth_started`, `cancel_requested`)가 0건인지 확인한다. 있으면 적용을 미룬다.
4. Supabase 점검 시간대(공지: 12-15 23:15 ~ 12-16 00:15 KST)와 겹치지 않는지 확인한다.

**각 migration 적용 후(공통)**: `orders/payments/order_events` 행 수가 기준값과 같고, 대상 함수의 EXECUTE 권한이 `postgres, service_role`뿐이며(`anon/authenticated` false), `cron.job` 2개가 그대로여야 한다. 통과하면 대응표(`evidence/MIGRATION_LEDGER_PROD_20261210.md`)에 운영 버전을 기록하고 다음 파일로 간다.

**파일별 추가 검증**
- 1·2: 함수가 존재하고 `service_role`만 실행 가능.
- 3: 인덱스 3개가 `indisvalid = true`.
- 4: 본문에 `on conflict (scope, key_hash)` 포함. 호출 시험은 운영 제한 테이블에 행을 쓰므로 하지 않고 CI 결과로 갈음한다.
- 5: 본문에 `'shipping_ready', 'shipped', 'delivered'` 포함.
- 6: 본문에 `v_order.status in ('shipping_ready', 'shipped', 'delivered')` 포함.
- 7: 본문에 `coalesce(v_requires_refund_account` 포함 + P0 가드 3종 유지 확인 후 **`verify_cancel_authorization_probe.sql` 실행, 기대값 `stranger=42501 guest_hash=22023 admin=22023`**(마지막 RAISE로 트랜잭션이 중단되어 쓰기 0건).
- 8: `has_table_privilege` 대조표로 의도한 권한만 늘었고 `anon`·`public`에는 새 권한이 없음을 확인.

**종료 단계**: 8건 완료 후 위 검증을 한 번 더 전체 실행하고, 영수증 `receipts/MIGRATION_APPLY_20261210.json`(적용 버전·전후 md5·검증 결과, 비밀 없음)과 관제 문서 GATE B를 갱신해 커밋한다.

## 5. 중단·되돌리기 기준

- migration 1건이라도 오류가 나면 **그 자리에서 멈춘다**(자동 재시도·다음 파일 진행 금지). 부분 적용 여부를 조회해 보고한다.
- 공통 검증 불일치(행 수 변화, 의도치 않은 권한 변화)도 즉시 중단.
- 7번 probe 결과가 기대와 다르면 `evidence/emergency_disable_payment_cancellation.sql`을 실행한다(사이트 경유 취소가 전부 멈추고 Toss 상점 콘솔에서 수동 처리).
- 되돌리기는 3절 표의 방법으로 한 건씩 한다. 되돌리기도 운영 변경이므로 필요하면 그 시점에 사용자에게 알린다. 최악의 경우 기준 백업(12-10)으로 새 프로젝트에 복원하는 경로가 있다.

## 6. 이 계획이 보장하지 않는 것

- 운영 Edge Function·프런트의 배포 상태 일치는 별도 확인 대상이다.
- 새 함수 2개의 실제 사용은 후보 Edge 코드 배포 이후다.
- LIVE READY의 나머지 조건(PG 승인, LIVE 키, 최종 QA, 실결제 1건 + 환불)은 이 승인과 무관하다.
- 12-10 복원 검증은 Supabase 확장(pg_cron, vault) 객체를 검증하지 못했다.

## 7. 승인 문구 제안

"운영 DB `qbftalhhyfcndanrcwpy`에 migration 8건(20260909061000 … 20261021164650)을 위 계획대로 repo 번호 순서로 1개씩 적용하는 것을 승인한다. 오류 시 중단하고 보고한다."
