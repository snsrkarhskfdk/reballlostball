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
2. 후보 Edge 17개를 같은 SHA에서 배포(비밀은 아직 TEST). 배포 직후 읽기 전용 확인과 TEST 결제 1건(별도 승인)으로 새 Edge + 새 DB 호환 확인. `site`·`site-header-test`는 소비자 감사 전까지 건드리지 않는다.
3. 사용자가 직접: Supabase Edge Secrets에 LIVE `TOSS_SECRET_KEY`, Vercel에 `TOSS_CLIENT_KEY=live_ck_…`와 운영 Turnstile 키 입력. 한쪽만 LIVE이면 결제는 실패하지만 돈은 움직이지 않는다. 두 쪽을 같은 작업 시간에 바꾼다.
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
