# CI/CD — develop PR 검증, main 릴리스 시 Cloud Run 자동 배포

기본 브랜치는 `develop`이다. 기능 작업은 `develop`으로 PR을 보내 CI를 통과한 뒤 머지한다. `develop`에는 배포가 없다. 운영 반영은 사용자가 요청할 때만 `develop → main` 릴리스 PR을 만들고, 그 PR이 `main`에 머지되는 순간 GitHub Actions가 Cloud Run에 배포한다. 수동 배포 버튼은 두지 않는다.

- 워크플로: [`ci.yml`](../../.github/workflows/ci.yml), [`release-gate.yml`](../../.github/workflows/release-gate.yml), [`deploy.yml`](../../.github/workflows/deploy.yml)
- 스크립트: [`scripts/ci/deploy-cloud-run.sh`](../../scripts/ci/deploy-cloud-run.sh)(릴리스 단계), [`scripts/ci/smoke.sh`](../../scripts/ci/smoke.sh)(스모크), [`scripts/backup/cloud-run-backup.sh`](../../scripts/backup/cloud-run-backup.sh)(배포 전 백업 Job), [`scripts/ci/setup-gcp-cicd.sh`](../../scripts/ci/setup-gcp-cicd.sh)(GCP 1회 설정)
- 기본 배포 런북·비밀 등록: [README.md](README.md)

## 1. 브랜치 흐름

```text
feat/yg-<n>-<slug> ──PR──▶ develop ──(사용자 요청 시) 릴리스 PR──▶ main ──push──▶ deploy.yml → Cloud Run
                    CI: verify          CI: verify + release-gate
```

| 단계 | 규칙 |
| --- | --- |
| 기능 PR | `develop`을 base로 연다. 제목 `YG-<n>: 요약`, 본문 `Ticket: YG-<n>`. 필수 검사 `verify` 통과, 충돌 없음, develop 최신 반영 후 머지. 머지 시 이슈가 완료로 바뀌지만 아직 운영에는 없다. |
| 릴리스 PR | head `develop`(같은 저장소) → base `main`. 제목 `Release YYYY-MM-DD`(키 넣지 않음), 본문에 이번 릴리스 티켓을 `Ticket:` 줄로 나열. 필수 검사 `verify` + `release-gate`. **merge commit**으로만 머지(squash 금지: develop과 main의 이력이 갈라진다). |
| 배포 | main push 1회 = 배포 1회. 사용자 요청 없이 릴리스 PR을 만들지 않는다. |

`main`을 base로 하는 다른 PR(기능 브랜치, fork의 develop 포함)은 `release-gate`가 실패해 머지할 수 없다. PR의 base를 main으로 바꾸면(`edited`) 게이트가 다시 돈다.

## 2. 워크플로와 실행 범위

| 이벤트 | ci `verify` | `release-gate` | deploy `preflight` | deploy `deploy`(GCP 인증) |
| --- | --- | --- | --- | --- |
| PR → develop (같은 저장소/fork) | 실행 | — | — | — |
| PR → main | 실행 | 실행 (develop@같은 저장소만 통과) | — | — |
| push develop | 실행 | — | — | — |
| push main | `deploy.yml` 안에서 실행 | — | 실행 | 활성화 + HEAD일 때만 |
| 태그, workflow_dispatch, 기타 브랜치 | — | — | — | — |

- `ci.yml`: `permissions: contents: read`, 시크릿·OIDC·environment 없음, `persist-credentials: false`. Node 22 → `npm ci` → `npm run typecheck` → `npm run db:migrate` → `npm test` → `npm run build`. DB는 job 안의 `postgres:16-alpine` 서비스 컨테이너(`yggdrasil_test_ci`, `scripts/test-db-target.mjs`의 localhost + `yggdrasil_test_*` 규칙을 만족)라 실행마다 비어 있다.
- `release-gate.yml`: `permissions: {}`. 코드를 체크아웃하지 않고 PR 메타데이터만 본다.
- `deploy.yml`: 워크플로 기본 권한 `{}`. `id-token: write`는 `deploy` job에만 있다. 그 job만 environment `production`(배포 브랜치 main 한정)에 들어간다.

## 3. 배포 순서 (`deploy.yml`)

1. **verify** — `ci.yml`을 그대로 호출해 main의 머지 커밋을 다시 검증한다.
2. **preflight**(인증 없음) — 저장소 변수 `DEPLOY_ENABLED=true`와 `GCP_PROJECT_ID`·`GCP_WIF_PROVIDER`·`GCP_DEPLOY_SA`가 모두 있어야 진행한다. 하나라도 없으면 경고와 요약에 "deploy skipped"를 남기고 끝난다(`deploy` job은 skipped, GCP 호출 0, 운영 영향 0). 설정이 있으면 `deploy-cloud-run.sh guard`로 이 SHA가 지금 `main` HEAD인지 확인한다.
3. **deploy** — `concurrency: deploy-production`(cancel-in-progress false)로 한 번에 하나만 돈다.
   1. Workload Identity Federation으로 단기 토큰을 받는다(`google-github-actions/auth`). 키 파일·장기 자격 증명은 없다.
   2. 이미지 `asia-northeast3-docker.pkg.dev/<PROJECT>/yggdrasil/yggdrasil:<커밋 SHA 40자>`를 빌드·푸시한다. `gha-creds-*.json`은 `.dockerignore`로 이미지에서 제외된다.
   3. `deploy-cloud-run.sh release`:
      - HEAD 재확인. 그 사이 main이 앞서 갔으면 skip(exit 0). 대기열에 있던 오래된 실행이나 재실행이 최신 배포를 덮지 못한다. 최신 커밋이 같은 변경을 포함해 곧 배포된다.
      - 현재 트래픽 100% 리비전 = **롤백 지점**. 트래픽이 나뉘어 있으면 중단한다.
      - **백업 Job** 실행 후 완료 대기. 실패하면 중단한다. 새 리비전이 뜨지 않았으니 마이그레이션도 시작되지 않는다.
      - `gcloud run deploy --no-traffic --tag c-<sha12>`: 후보 리비전. 컨테이너가 `db:migrate` 후 서버를 띄우므로 마이그레이션이 실패하면 리비전이 Ready가 되지 않고 명령이 실패한다. 트래픽은 롤백 지점에 그대로 있다.
      - 후보 태그 URL에 **스모크**. 실패하면 트래픽을 옮기지 않고 중단한다.
      - 트래픽 100%를 후보로 옮기고 서비스 URL에 스모크. 실패하면 **자동 롤백**(이전 리비전 100%) 후 다시 스모크. 롤백 성공은 exit 1(배포 실패), 롤백이나 재확인 실패는 exit 2(`ROLLBACK FAILED`)로, 둘 다 job 실패다.

스모크(`smoke.sh`, 자격 증명 없음, 응답 본문은 출력하지 않음):

| 검사 | 기대 |
| --- | --- |
| `GET /api/health` | 200, `"ok":true` |
| `GET /` | 200, SPA 셸(`id="root"`) |
| `GET /api/config` | 200, `supabaseUrl`이 `https://`로 시작(비밀 바인딩 확인) |
| `GET /api/todos/today`(토큰 없음) | 401(인증 미들웨어 동작) |
| `GET /api/share/<임의 토큰>` | 404 `Not found`(DB 조회 경로. DB 장애면 500) |

## 4. DB 안전 원칙

**리비전 롤백은 앱만 되돌린다. DB는 되돌리지 않는다.** 마이그레이션은 후보 리비전이 뜰 때 운영 DB에 적용된다. 이후 스모크가 실패해 이전 리비전으로 돌아가도 새 스키마는 남는다.

그래서 모든 마이그레이션은 **직전 릴리스 앱과 호환**되어야 한다(expand → contract):

- 허용: 테이블·nullable 컬럼·기본값 있는 컬럼·인덱스 추가, 새 코드가 아직 안 쓰는 객체 추가.
- 한 릴리스에서 금지: 컬럼/테이블 삭제·이름 변경, 타입 축소, NOT NULL 추가(기본값 없이), 이전 앱이 쓰는 제약 강화. 두 릴리스로 나눈다. N에서 사용을 멈추고, N+1에서 삭제한다.
- 이전 앱이 새 스키마에서 기동해도 안전하다. drizzle migrator는 이미 적용된 이력보다 오래된 마이그레이션을 다시 돌리지 않는다. 이전 리비전의 콜드 스타트 `db:migrate`는 아무것도 하지 않는다.
- 호환이 깨지는 변경이 꼭 필요하면 자동 배포를 쓰지 않는다. `DEPLOY_ENABLED=false` → 7절 수동 절차로 백업 → 짧은 중단을 감수하고 배포한다. 실패 시 8절 DB 복구까지 계획한 뒤 진행한다.

**배포 전 백업** — Cloud Run Job `yggdrasil-backup`(이미지 `postgres:17-alpine`, 서비스 계정 `yggdrasil-backup`):

1. `pg_dump`로 `public` + `drizzle` 스키마를 덤프한다. 범위는 맥 일일 백업과 같다. Supabase 관리 스키마(`auth`, `storage`)는 제외한다.
2. **복원 검사**: 컨테이너 안에 임시 PostgreSQL을 띄워 `pg_restore --exit-on-error`로 복원한다. 원본과 `public` 테이블 목록, drizzle 마이그레이션 이력(개수·최신 시각·해시)이 일치해야 한다.
3. 통과한 덤프만 비공개 버킷 `gs://<PROJECT>-db-backups/yggdrasil-<UTC시각>.dump`에 쓴다. SA는 생성·읽기만 할 수 있고 삭제·덮어쓰기는 못 한다. 버킷 수명 주기는 30일이다.

한계: 복원 검사는 스키마와 이력을 대조한다. 행 수는 덤프 시점 스냅샷이라 운영 중 원본과 정확히 비교하지 않는다. 행 보존은 로컬 연습(9절)에서 표식 행으로 확인했다. Supabase Free 플랜의 자동 백업에는 의존하지 않는다. 기존 맥 일일 백업([README.md](README.md) 6단계)은 그대로 둔다.

## 5. 배포 결과 → 이슈 연결

- `deploy` job이 environment `production`을 쓰므로 GitHub가 배포(deployment)를 자동 생성한다. `deployment_status`(in_progress/success/failure)가 기존 웹훅으로 들어온다. `environment_url`은 서비스 URL이고, 실패하면 Actions 실행 URL이 근거로 남는다.
- 웹훅은 `deployment.sha`(main 머지 커밋)와 같은 SHA의 PR/커밋 근거를 가진 이슈에 배포 근거를 붙인다. 릴리스 PR 본문의 `Ticket:` 줄이 그 연결을 만든다.
- PR 본문의 산문에 쓴 다른 키는 상태를 바꾸지 않는다. 본문은 `Ticket:` 줄만 읽는다([github-tracking.md](../github-tracking.md)). 그래서 릴리스 PR이나 다른 PR이 머지돼도 언급만 된 이슈는 완료되지 않는다.

## 6. 활성화 (사용자 승인 후, 순서대로)

현재 상태: **활성화 대기**. 워크플로가 main에 들어가도 아래를 끝내기 전에는 배포하지 않는다.

1. **GitHub 설정**: 10절 명령으로 ruleset 2개, environment `production`(main 한정), Actions 기본 권한 read를 적용한다.
2. **GCP 설정**(개인 프로젝트, 소유자 계정):
   ```sh
   DRY_RUN=1 scripts/ci/setup-gcp-cicd.sh yggdrasil-ws                              # 계획만 출력, 호출 0
   CLOUDSDK_ACTIVE_CONFIG_NAME=personal scripts/ci/setup-gcp-cicd.sh yggdrasil-ws   # 적용(재실행 안전)
   CLOUDSDK_ACTIVE_CONFIG_NAME=personal gcloud --project yggdrasil-ws run jobs execute yggdrasil-backup --region asia-northeast3 --wait
   ```
   만드는 것과 권한:

   | 대상 | 내용 |
   | --- | --- |
   | WIF pool `github` / provider `yggdrasil-main` | issuer `token.actions.githubusercontent.com`, 조건 `assertion.repository=='borobong2/yggdrasil' && assertion.ref=='refs/heads/main' && assertion.environment=='production'` |
   | SA `yggdrasil-deploy` | `roles/iam.workloadIdentityUser`(위 저장소 principalSet만), 프로젝트 `roles/run.developer`, AR 저장소 `yggdrasil`에만 `roles/artifactregistry.writer`, 런타임 SA `yggdrasil-run`에만 `roles/iam.serviceAccountUser`. Secret Manager·DB 접근 없음 |
   | 버킷 `<PROJECT>-db-backups` | 서울, 균일 접근, 공개 차단, 30일 후 삭제 |
   | SA `yggdrasil-backup` | 비밀 `DATABASE_URL`만 `secretAccessor`, 버킷 `objectCreator` + `objectViewer` |
   | Job `yggdrasil-backup` | `postgres:17-alpine`, 버킷을 `/backup`에 마운트, 재시도 0, 15분 제한, 1 vCPU/1 GiB |

3. **변수**(저장소 Variables, 비밀 아님). `DEPLOY_ENABLED`는 맨 마지막에 둔다:
   ```sh
   gh variable set GCP_PROJECT_ID   -R borobong2/yggdrasil --body yggdrasil-ws
   gh variable set GCP_WIF_PROVIDER -R borobong2/yggdrasil --body projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github/providers/yggdrasil-main
   gh variable set GCP_DEPLOY_SA    -R borobong2/yggdrasil --body yggdrasil-deploy@yggdrasil-ws.iam.gserviceaccount.com
   gh variable set GCP_BACKUP_JOB   -R borobong2/yggdrasil --body yggdrasil-backup
   gh variable set DEPLOY_ENABLED   -R borobong2/yggdrasil --body true     # 끄기: --body false
   ```
4. **첫 릴리스** 전 확인: 백업 Job 수동 1회 성공, AR 정리 정책 검토(11절), 사용자가 릴리스 PR을 요청한다.

## 7. 수동 배포 대체 절차

Actions가 동작하지 않을 때만 쓴다. 소유자 맥, `CLOUDSDK_ACTIVE_CONFIG_NAME=personal`.

```sh
gh variable set DEPLOY_ENABLED -R borobong2/yggdrasil --body false   # 자동 배포와 겹치지 않게
git fetch origin && git switch --detach origin/main && git status --porcelain   # 비어 있어야 함
export P=yggdrasil-ws SHA=$(git rev-parse HEAD)
export IMAGE=asia-northeast3-docker.pkg.dev/$P/yggdrasil/yggdrasil:$SHA
npm ci && npm run typecheck && npm run build                         # 테스트는 격리 DB에서 npm test
gcloud --project $P auth print-access-token | docker login -u oauth2accesstoken --password-stdin https://asia-northeast3-docker.pkg.dev
docker buildx build --platform linux/amd64 -t "$IMAGE" --push .
PROJECT_ID=$P BACKUP_JOB=yggdrasil-backup scripts/ci/deploy-cloud-run.sh release   # 백업·후보·스모크·자동 롤백 동일
```

`scripts/deploy.sh $P`는 최초 구축·비밀 변경 반영용이다. 백업과 자동 롤백이 없다. 쓸 때는 먼저 백업 Job(또는 `scripts/backup/backup.sh`)을 돌리고, 현재 리비전 이름을 적어 둔다(`gcloud run services describe yggdrasil --region asia-northeast3 --format='value(status.traffic)'`). 이 스크립트는 끝에 트래픽을 최신 리비전으로 옮기고 `smoke.sh`를 실행한다.

### 수동 롤백 (Rollback by hand)

```sh
gcloud --project $P run revisions list --service yggdrasil --region asia-northeast3       # 마지막 정상 리비전 확인
gcloud --project $P run services update-traffic yggdrasil --region asia-northeast3 --to-revisions <REVISION>=100
scripts/ci/smoke.sh "$(gcloud --project $P run services describe yggdrasil --region asia-northeast3 --format='value(status.url)')"
```

## 8. DB 복구 (데이터가 잘못됐을 때만)

먼저 앞으로 고치는 마이그레이션(forward fix)을 검토한다. 복원하면 **백업 시각 이후의 쓰기가 사라진다**. 손실 범위는 마지막 배포 전 백업 이후부터 지금까지다.

```sh
gh variable set DEPLOY_ENABLED -R borobong2/yggdrasil --body false
# 1) 앱을 백업 시점과 맞는 리비전으로 (7절 수동 롤백)
# 2) 지금 상태도 보존: scripts/backup/backup.sh  (또는 백업 Job 실행)
gcloud --project $P storage ls gs://$P-db-backups/                                  # 3) 복원할 덤프 선택
gcloud --project $P storage cp gs://$P-db-backups/yggdrasil-<시각>.dump /tmp/restore.dump
read -rs DATABASE_URL && export DATABASE_URL                                        #    session pooler URL
pg_restore --clean --if-exists --single-transaction --no-owner --no-privileges -d "$DATABASE_URL" /tmp/restore.dump   # 4) 전부 또는 전무
scripts/ci/smoke.sh <서비스 URL>; rm /tmp/restore.dump                                # 5) 확인
```

`--single-transaction`이라 중간에 실패하면 DB는 복원 전 그대로다. `--no-privileges`라 GRANT는 복원하지 않는다. 운영에 적용하기 전에 같은 덤프를 빈 로컬 DB에 먼저 복원해 보고(9절), 복원 후 스모크로 앱 접근을 확인한다. `drizzle` 이력도 같이 복원되므로 이후 배포의 `db:migrate`가 빠진 마이그레이션을 다시 적용한다. 그 마이그레이션이 문제였다면 먼저 고친 뒤 다시 릴리스한다.

## 9. 실패·복구 연습 (운영 접근 없이)

| 시나리오 | 방법 | 기대 결과 |
| --- | --- | --- |
| 오래된 SHA, 백업 실패, 마이그레이션/기동 실패, 후보 스모크 실패, 승격 후 스모크 실패, 승격 실패, 롤백 실패, 롤백 후 재확인 실패, 트래픽 분할, SHA 아닌 이미지 태그 | `test/deploy-scripts.test.ts` — 가짜 `gcloud`/`git`/`curl`로 `deploy-cloud-run.sh` 실행, 호출 순서·트래픽 상태·종료값 대조 | skip(0) / 중단(1, 트래픽 불변) / 롤백(1, 이전 리비전) / `ROLLBACK FAILED`(2). 출력에 비밀 표식 없음 |
| 스모크 정합 | 같은 테스트에서 실제 앱(`createApp`)에 `smoke.sh` 실행, DB 경로 500으로 깨뜨리기 | 통과 5/5, 깨지면 `FAIL db-share-lookup` |
| GCP 설정 계획 | `DRY_RUN=1 setup-gcp-cicd.sh`를 테스트로 고정 | 조건(repo·main·production), 역할 7개 정확히, Job 스크립트가 저장소 파일과 동일 |
| 백업 + 복원 검사 | 격리 PostgreSQL 17에 마이그레이션 + 표식 행 → `cloud-run-backup.sh`(`PG_BIN` 로컬) → 빈 DB에 복원 | 덤프 1개, 표식·마이그레이션·테이블 수 일치. 원본 불가·복원 불가면 실패하고 덤프를 남기지 않음 |
| 기존 DB 위 복원 | 백업 뒤 표식 행 추가 → 8절 `pg_restore --clean --if-exists --single-transaction` | exit 0, 백업 시점 표식만 남고 이후 쓰기는 사라짐(손실 경계 확인), 이력 25 유지 |
| 마이그레이션 실패 | 격리 DB에 깨진 마이그레이션 추가 후 `db:migrate && 서버 시작` | exit 1, 서버 미기동, 트랜잭션 롤백(이력·테이블 불변) |

## 10. GitHub 설정 (CI가 develop에 들어간 뒤 적용)

필수 검사 이름은 job 이름 `verify`, `release-gate`(GitHub Actions app id 15368)다.

```sh
R=borobong2/yggdrasil
# develop: PR 필수, verify 필수 + 최신 반영, 강제 push·삭제 금지
gh api -X POST repos/$R/rulesets --input - <<'JSON'
{
  "name": "develop",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/heads/develop"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": { "required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false,
      "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false,
      "allowed_merge_methods": ["merge", "squash"] } },
    { "type": "required_status_checks", "parameters": { "strict_required_status_checks_policy": true, "do_not_enforce_on_create": false,
      "required_status_checks": [ { "context": "verify", "integration_id": 15368 } ] } }
  ]
}
JSON
# main: PR(merge commit만) 필수, verify + release-gate 필수, 직접 push·강제 push·삭제 금지
gh api -X POST repos/$R/rulesets --input - <<'JSON'
{
  "name": "main",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/heads/main"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": { "required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false,
      "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false,
      "allowed_merge_methods": ["merge"] } },
    { "type": "required_status_checks", "parameters": { "strict_required_status_checks_policy": false, "do_not_enforce_on_create": false,
      "required_status_checks": [ { "context": "verify", "integration_id": 15368 }, { "context": "release-gate", "integration_id": 15368 } ] } }
  ]
}
JSON
# production environment: main 브랜치에서만 배포
gh api -X PUT repos/$R/environments/production --input - <<'JSON'
{ "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true } }
JSON
gh api -X POST repos/$R/environments/production/deployment-branch-policies -f name=main -f type=branch
# Actions 기본 토큰 읽기 전용, 워크플로가 PR 승인 불가
gh api -X PUT repos/$R/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false
```

- main의 `strict`가 false인 이유: main은 develop 릴리스만 받는다. 그래서 PR 병합 결과 트리가 develop과 같다. strict를 켜면 릴리스마다 main → develop 역병합이 필요하다. 머지 커밋은 `deploy.yml`의 `verify`가 다시 검증한다.
- `bypass_actors`가 비어 있으면 관리자도 우회하지 못한다. 긴급 시 ruleset을 끄는 것도 기록이 남는 설정 변경이다.
- 확인:
  ```sh
  gh api repos/$R/rulesets --jq '.[] | {id, name, enforcement}'
  gh api repos/$R/rules/branches/main --jq '.[].type'; gh api repos/$R/rules/branches/develop --jq '.[].type'
  gh api repos/$R/environments/production --jq '.deployment_branch_policy'
  ```
- 실패·성공 사례: (1) 실패하는 테스트를 넣은 기능 PR → `verify` 실패, 머지 버튼 차단. (2) 기능 브랜치 → main PR → `release-gate` 실패. (3) develop → main PR → 둘 다 성공. (4) `git push origin HEAD:main` → 거부. (5) 충돌 PR → 머지 불가.
- 공개 저장소라 rulesets를 쓸 수 있다. fork PR 워크플로는 첫 기여자 승인이 필요하다(기본값). fork PR에는 시크릿이 전달되지 않는다.

## 11. scripts/deploy.sh · Dockerfile 검토

| 항목 | 판단 | 조치 |
| --- | --- | --- |
| Dockerfile `CMD npm run db:migrate && exec npm start` | 마이그레이션 실패 시 컨테이너 종료 → 리비전 Not Ready → 트래픽 미전환. 자동 배포의 안전 전제로 사용 | 유지 |
| 콜드 스타트마다 migrate | 이전 리비전 콜드 스타트는 no-op(4절). 동시 migrate 잠금은 없지만 max-instances 1, 새 마이그레이션은 후보만 적용 | 유지, 위험 기록 |
| devDependencies 포함, root 실행, 베이스 이미지 digest 미고정 | 크기·공급망 위험(기존 ponytail 메모) | 변경 없음, 후속 검토 |
| `.dockerignore` | CI에서 생기는 `gha-creds-*.json`이 이미지에 들어갈 수 있었음 | 제외 추가 |
| `deploy.sh` 계정 가드·stdin 비밀 입력 | 적절 | 유지 |
| `deploy.sh` 트래픽 | CI가 트래픽을 특정 리비전에 고정한 뒤에는 단순 `run deploy`로 새 리비전에 트래픽이 가지 않음 | 끝에 `update-traffic --to-latest` 추가 |
| `deploy.sh` 확인 | `/api/health`만 확인 | `smoke.sh`로 교체 |
| `deploy.sh` 백업·롤백 | 없음 | 문서(7절)로 보완. 평소 경로는 `deploy.yml` |
| `deploy.sh` 로컬 작업 트리 빌드(`-dirty` 태그 허용) | 수동 경로에서 검증 안 된 코드가 나갈 수 있음 | 7절 절차는 깨끗한 `origin/main`만 사용 |
| AR 정리 정책 `keep-latest-2` | 후보 실패가 이어지면 롤백 지점 이미지가 지워질 수 있다. min-instances 0이라 콜드 스타트 실패 가능 | **활성화 전 결정 필요**: keepCount 5 이상 권장(비용 소폭) |
