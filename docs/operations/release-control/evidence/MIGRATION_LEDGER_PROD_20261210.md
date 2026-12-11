# 운영 DB migration 대응표 (2026-12-10)

운영 `qbftalhhyfcndanrcwpy`는 2026-06-02부터 MCP `apply_migration`으로 적용했다. 이 도구는 적용 시각으로 버전을 새로 찍기 때문에 운영 이력의 **버전 번호는 repo 파일 번호와 다르고, 이름으로 대응한다**. 2건(20260711…)만 번호가 같다. 이것은 12-09 신규 문제가 아니라 처음부터 있던 체계다.

## 규칙 (재발 방지)

1. 운영에 `supabase db push`나 `migration up`을 실행하지 않는다. 번호가 달라서 이미 적용된 31건 중 일부를 다시 적용하려 하거나 거부된다.
2. 운영 적용은 아래 "미적용" 행만, repo 번호 순서로, 파일 1개씩 `apply_migration`(name = repo 파일의 번호 뒤 이름)으로 한다. 적용할 때마다 이 표에 운영 버전을 기록한다.
3. `claim_payment_cancellation_v1`을 다시 정의하는 파일(`20260914000000`)을 적용한 뒤에는 `verify_cancel_authorization_probe.sql`을 실행한다. 기대값은 `stranger=42501 guest_hash=22023 admin=22023`이다. 다르면 즉시 `emergency_disable_payment_cancellation.sql`을 실행한다.
4. 새 DB에서의 회귀 검사: CI `Data API grants`가 전체 migration을 재생한 뒤 최종 함수에 대해 무관 회원 42501, 토큰 없는 호출 42501, 정당한 비회원 22023을 확인한다(`scripts/test-data-api-grants.mjs`).
5. 이력을 repo 번호로 맞추는 `supabase migration repair`는 운영 메타데이터 변경이므로 별도 승인 대상이다. 현재 권장안은 이 대응표를 유지하는 것이다.

## 대응 (repo → 운영)

| repo 버전 | 이름 | 운영 |
|---|---|---|
| 0001 | init | 20260602130652 (init_schema) |
| 0002 | admin_and_customer_policies | 20260602131123 |
| 0003 | indexes_and_policy_cleanup | 20260602131447 |
| 0004 | auth_profiles_and_mypage | 20260605062131 |
| 0005 | login_id_for_profiles | 20260605100247 |
| 0006 | login_id_edge_function_cleanup | 20260605101144 |
| 0007 | admin_catalog_write_access | 20260610042543 |
| 20260711055444 | production_commerce_security | 같은 번호 |
| 20260711055557 | commerce_foreign_key_indexes | 같은 번호 |
| 20260820090000 | add_s_grade_and_special_shipping | 20260820092345 |
| 20260820091000 | catalog_final_prices | 20260820092358 |
| 20260825220500 | order_shipping_tracking | 20260825130422 |
| 20260827093500 | expire_order_reservations_cron | 20260827093905 |
| 20260828043000 | payment_confirm_webhook_race | 20260828053746 |
| 20260828060000 | payment_reconcile_scheduler | 20260828055039 |
| 20260901080000 | mobile_payment_return_capability | 20260901080652 |
| 20260901102500 | mobile_paid_guest_token_rotation | 20260901103235 (…_v2) |
| 20260901104000 | payment_return_capability_ttl | 20260901104602 |
| 20260903130000 | store_manager_ops | 20260903050934 |
| 20260906150000 | admin_ops_console_v2 | 20260906162111 |
| 20260907050000 | admin_ops_console_v3_closure | 20260906203518 |
| 20260907051000 | admin_ops_console_v3_policy_hardening | 20260906203528 |
| 20260907052000 | admin_ops_console_v3_advisor_cleanup | 20260906204039 |
| 20260909061000 | admin_order_notes_per_order | 20261210132744 (12-10 승인 적용, 새 함수·service_role 전용 확인) |
| 20260909210500 | admin_latest_payment_per_order | 20261210132759 (12-10 승인 적용, 새 함수·service_role 전용 확인) |
| 20260909211500 | orders_pagination_indexes | 20261210132814 (12-10 승인 적용, 인덱스 3개 valid) |
| 20260911000000 | edge_rate_limit_insert_race | 20261210132830 (12-10 승인 적용, prosrc md5 = repo) |
| 20260911001000 | guest_token_rotation_settled_states | 20261210132854 (12-10 승인 적용, prosrc md5 = repo) |
| 20260911002000 | payment_cancel_null_authorization | 20261209092020 (P0 수정, 12-09 승인 적용; 본문 prosrc md5 `70b761eb…` = repo) |
| 20260911003000 | finalize_confirmation_after_fulfilment | 20261210132925 (12-10 승인 적용, prosrc md5 = repo) |
| 20260914000000 | payment_cancel_refund_account_null | 20261210132950 (12-10 승인 적용, prosrc md5 = repo) · P0 가드 유지, probe `42501/22023/22023` |
| 20261021164650 | explicit_data_api_grants | 20261210133017 (12-10 승인 적용; 대상 10개 테이블 ACL 전후 동일 = 이 프로젝트에서는 no-op) |

12-10 22:27~22:31 KST(13:27~13:31 UTC)에 사용자 승인으로 8건 모두 적용했다. 근거: `receipts/MIGRATION_APPLY_20261210.json`, 계획: `MIGRATION_APPLY_PLAN_20261210_KO.md`. 이제 repo의 모든 migration이 운영에 대응된다.

## 12-09 수정의 사후 대응

- 수정 전 운영 본문은 `forensic_vulnerable_claim_payment_cancellation_v1_DO_NOT_APPLY.sql`(md5 `7d324189…`)에 포렌식 기록으로만 남긴다. 롤백 대상이 아니다.
- 장애 시에는 `emergency_disable_payment_cancellation.sql`을 실행한다. service_role의 EXECUTE를 회수하므로 사이트 경유 취소가 전부 멈추고, 취소는 Toss 상점 콘솔에서 수동 처리한다.
- 12-10 오전 운영 재검증: `verify_cancel_authorization_probe.sql` 결과 `stranger=42501 guest_hash=22023 admin=22023`(마지막 RAISE로 트랜잭션 중단, 쓰기 0건).
