# LIVE 전환·롤백 계획 — 2026-12-11 (계획만, 실행 전 승인 필요)

새 버전 번호 없음. 이 문서는 `FINAL_LAUNCH_CONTROL_KO.md`의 FINAL CUTOVER 절이 가리키는 상세 계획이다.

## 1. 현재 사실 (읽기 전용 확인, `receipts/PROD_STATE_SNAPSHOT_20261211.json`)
- 운영 Edge 19개는 모두 09-08 이전 코드다(17개는 저장소 함수와 대응, `site`·`site-header-test`는 대응 없음). 후보와 같은 코드가 아니다.
- 크론 2개 정상. 정산 크론은 2분마다 Edge `reconcile-payments`를 호출하고 200과 `{claimed:0,...}`을 받는다. 이는 크론→Edge→비밀 검증→DB 함수 경로가 새 DB(migration 8건 적용 후)에서도 동작한다는 증거다. **토스 호출 경로는 대기열이 비어 있어 아직 증명되지 않았다.** 서울 리전 확인도 마찬가지다.
- 운영 빌드는 설계상 LIVE 키가 없으면 실패한다(`scripts/public-config.mjs`: 운영 빌드에 `live_ck_` 필수, Turnstile test 키 금지). 따라서 **후보 프런트는 LIVE 키를 넣기 전에는 운영에 배포되지 않는다.** 이것이 "LIVE 키 강제"이며 제거하지 않는다.
- 현재 운영 REVIEW 프런트(`dpl_DYvsT1qPu6mfkwaTrEiZ8vEinDBd`)는 TEST 키라 실결제가 일어나지 않는다. 즉 전환 전까지 결제창은 자연스럽게 "잠긴" 상태다.

## 2. 지금(비용안 보류 중) 할 수 있는 것
1. 완료: 운영 상태 스냅샷, 반품 문구 배포, 정산 경로 일부 증거.
2. 가능: 후보 Edge 17개의 전환 전 점검표 정리, 롤백 세트 준비(Edge 소스는 배포 직전에 `get_edge_function`으로 받아 저장).
3. 불가(결정·입력 대기): 격리 환경 검증(TEST Supabase 복원 = 비용안), 새 백업(DB 비밀번호), 토스 콘솔 대조, LIVE 키, PG 승인.

## 3. 전환 순서 (모든 선행 조건 충족 후)
선행 조건: ① PG 승인 ② 비용안 확정·Pro 전환 ③ 새 백업 성공 ④ 격리 환경에서 후보 Edge 17개 + 후보 프런트 시험 통과 ⑤ LIVE 키 준비(사용자) ⑥ 후보 SHA 하나로 고정, 정확 SHA의 Full QA 성공.

1. 롤백 세트 저장: 현 운영 Edge 19개 소스, 현 Edge 비밀 이름 목록, Vercel 환경 변수 이름 목록, 운영 프런트 `dpl_DYvsT1qPu6mfkwaTrEiZ8vEinDBd`.
2. **(12-11 정정)** 후보 Edge는 운영 런타임에서 `live_sk_` 키가 아니면 결제를 거부한다(원본 코드 `TossPaymentsProvider`의 LIVE 키 강제, 격리 코드의 `paymentKeyEnvironment()`도 같음). 따라서 **TEST 비밀로 운영에 후보 Edge를 먼저 배포할 수 없다**(배포하면 지금의 TEST 결제창이 503). 후보 Edge의 호환·동작 실증은 격리 환경(`DENO_ENV=test`)에서만 한다. 격리 환경이 없으면 운영 배포 시점이 곧 첫 실증이므로 별도 승인 사항으로 올린다.
3. 사용자가 직접 입력: Supabase Edge Secrets에 LIVE `TOSS_SECRET_KEY`, Vercel에 `TOSS_CLIENT_KEY=live_ck_…`와 운영 Turnstile 키. **Edge 17개 배포 + migration(서울 리전, TEST/LIVE 격리) 적용 + LIVE 비밀 입력 + 프런트 배포를 하나의 작업 시간대에** 한다. 중간 상태에서는 결제가 실패하지만 돈은 움직이지 않는다. 격리 migration 적용 직후 기존 주문 9건은 UNKNOWN이 되어 매출·배송·환불·정산에서 빠진다. 토스 콘솔 대조 후 `admin_classify_order_payment_environment_v1`로 분류한다(승인 후).
4. 후보 프런트를 운영에 배포(`reviewNotice` 제거 포함). 빌드가 실패하면 키가 빠진 것이므로 키를 확인한다.
5. 별도 승인 후 실결제 1건 → 즉시 환불. 정산 크론 로그와 주문·결제 상태 대조.
6. 이상이 있으면 아래 롤백.

## 4. 롤백
- 프런트: `dpl_DYvsT1qPu6mfkwaTrEiZ8vEinDBd`(또는 그 이전 `dpl_14XKhES381Da1nxPmSVJcLjkp8nB`)로 되돌린다.
- Edge: 1단계에서 저장한 소스를 재배포.
- 키: TEST 키로 복귀(결제창이 다시 TEST로 열림). 실결제가 이미 발생했다면 환불 절차는 사용자 승인으로 진행한다.
- DB: 되돌리지 않는다. 8건의 migration은 되돌릴 때 P0 취약 함수가 되살아나므로 `forensic_vulnerable_…_DO_NOT_APPLY.sql`은 절대 재적용하지 않는다.

## 5. 지금 못 하는 것에 대한 명시
격리 환경 검증, 토스 호출 경로(서울 리전), 후보 Edge의 운영 호환 실측, 새 백업, EFS 복구 확인은 **하지 않았다.** 결과를 PASS로 적지 않는다.

## 6. 백업·복원 범위 (12-11 정리, 실제 새 복원은 하지 않음)
기준: R07 백업 `reball_prod_20261210T115153Z.dump`(3,182,238 B, EFS, 사용자 PC 로컬)와 격리 복원 PASS 기록(`receipts/R07_20261210_*.json`).
- **덤프에 들어 있는 것**: public 테이블 데이터와 스키마, 함수, 정책, 권한(복원 후 행 수 9/9/4/4/72, P0 함수 md5 일치로 확인).
- **덤프로 복원되지 않는 것(복원 오류 11건의 정체)**: `pg_cron`, `pg_net`, `supabase_vault` 확장 객체. 복원 후 직접 다시 만들어야 한다.
  1. 확장 3개를 대시보드에서 켠다.
  2. 크론 2개: `supabase/migrations/20260827093500_expire_order_reservations_cron.sql`, `20260828060000_payment_reconcile_scheduler.sql`(+ 서울 리전판 `20261211000000_…`)의 `cron.schedule` 문만 재실행한다. 크론 명령은 지문(md5)으로 원본과 대조한다(`receipts/PROD_STATE_SNAPSHOT_20261211.json`).
  3. Vault 비밀 `reball_payment_reconcile_scheduler`: 값은 덤프에 없다. 새 무작위 값을 만들어 Vault에 넣는다(Edge는 해시로 대조하므로 Edge 쪽 값은 따로 필요 없음). 값은 채팅·Git·로그에 남기지 않는다.
  4. Edge Function 19개와 Edge Secrets: 소스는 롤백 세트(3절 1단계)에서, 비밀 값은 사용자가 직접 재입력한다.
  5. 권한: 역할 비밀번호는 덤프에 없다. 복원 후 `tools/PROD_FINGERPRINT.sql` 결과를 기준 파일 `receipts/PROD_FINGERPRINT_BASELINE_20261211.json`과 `tools/compare_fingerprint.mjs`로 대조한다.
- **복구 수단**: EFS 암호화 덤프는 같은 Windows 계정에서만 열린다. 계정·인증서를 잃으면 열 수 없으므로, 복호화 가능한 인증서 내보내기를 사용자가 직접 보관해야 한다(채팅으로 보내지 않음).
- **새 백업**: 선행 조건 ③. 사용자가 DB 비밀번호를 창에서 직접 입력해 `tools/R07_backup_export.ps1`(또는 `R07_export_v2.cmd`)로 실행한다. 사용자 데이터는 GitHub·CI에 올리지 않는다.
- **이관·복원 전후 비교**: 위 지문 SQL을 전·후에 실행해 `node tools/compare_fingerprint.mjs before.json after.json`이 IDENTICAL이어야 한다. migration으로 함수가 바뀌는 구간(TEST/LIVE 격리 migration 등)에서는 함수 digest·migrations 항목 차이가 예상 변경인지 별도로 기록한다.
