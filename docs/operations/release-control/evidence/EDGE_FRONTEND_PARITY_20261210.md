# 운영 Edge Function · 프런트 배포본 ↔ 후보(PR #37) 일치 확인 — 2026-12-10

읽기 전용 조사. 운영에는 아무것도 바꾸지 않았다. 비밀값은 읽지도 기록하지도 않았다.

## 결론
**운영 Edge Function과 프런트는 후보 코드가 아니다. 둘 다 더 오래된 코드다.** 후보의 백엔드 수정 중 DB(migration) 8건만 12-10에 운영에 들어갔고, Edge·프런트 수정은 아직 배포되지 않았다.

## Edge Function (프로젝트 qbftalhhyfcndanrcwpy)
- 운영 18개 함수의 마지막 배포는 모두 **2026-09-08 11:40 UTC 이전**이다 (payment-confirm / prepare-payment = 09-01, admin 계열 = 09-08, 나머지는 7월 이전).
- 이 사실은 `list_edge_functions`의 `updated_at`으로 확인했다.
- repo의 `supabase/functions`는 09-09 이후 파일 10개가 바뀌었다 (payment-confirm, prepare-payment, create-order, auth-assist, login-with-identifier, signup-with-login-id, admin-orders-page, `_shared/payments.ts`, `_shared/security.ts`, `_shared/supabase.ts`).
- **직접 소스 대조는 payment-cancel 1개(와 그 `_shared` 번들)만 했다.** 운영본에는 후보의 다음 수정이 없다.
  - `_shared/supabase.ts`: 일시적 DB 오류를 503으로 구분하는 처리가 없다. 운영본은 모두 422로 처리하므로, 일시 장애가 "확정 실패"로 보일 수 있다.
  - `_shared/payments.ts`: LIVE 키 강제와 `tossClientKey()`가 없다.
  - `_shared/security.ts`: 운영에서 CAPTCHA test secret을 막는 검사가 없다.
- 나머지 17개 함수의 소스는 읽지 않았다. 배포 시각과 repo 변경 이력으로 추정한 것이며 확인된 사실이 아니다.
- repo에 없는 운영 함수가 2개 있다: `site`, `site-header-test` (6월 배포, 용도 미확인).

## 프런트 (Vercel 프로젝트 reballlostball)
- 운영 production = `dpl_14XKhES381Da1nxPmSVJcLjkp8nB`, 커밋 `b87f396` (브랜치 `fix/pg-review-footer-business-info`, 12-10 사용자 승인 배포).
- 후보 HEAD와 `b87f396`의 차이는 198개 파일 (+14,701 / −531줄)이며 `vercel.json` 82줄도 바뀐다. 후보의 프런트 수정(결제 복귀·주문 상태 경합 등)은 운영에 없다.
- 즉 운영 프런트는 PR #37 후보가 아니라 별도 계열의 최소 수정본이다.

## 이번 migration 8건과의 호환 (미확인 위험)
- 교체한 4개 함수는 시그니처가 같아 `CREATE OR REPLACE`가 성공했다. **구 Edge 코드가 새 본문과 함께 정상 동작하는지는 운영에서 시험하지 않았다.**
- 특히 `finalize_payment_confirmation_v1`과 `rotate_guest_lookup_token_after_payment_v2`의 동작 변화가 구 `payment-confirm`에 미치는 영향이 해당한다. 확인하려면 별도 승인된 TEST 결제 1건이 필요하다.
- 읽기 전용으로 확인한 안전 신호: 12-10 22:30 KST 이후 크론 2개가 정상 실행됐고, 주문·결제 건수는 변하지 않았다.

## 다음 결정 (사용자)
1. 후보의 Edge 수정 10개 파일을 운영에 배포할지 (배포 전 구/신 비교 시험 필요).
2. 후보 프런트를 운영에 올릴지, 현재 `b87f396`을 LIVE 직전까지 유지할지.
3. 구 Edge + 새 DB 함수 조합의 호환을 TEST 결제 1건으로 확인할지.
