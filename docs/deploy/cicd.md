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

`main`을 base로 하는 다른 PR(기능 브랜치, fork의 develop 포함)은 `release-gate`가 실패해 머지할 수 없다. PR의 base를 main으로 바꾸면(`edited`) 게이트가 다시 돈다. 게이트는 `pull_request_target`으로 **기본 브랜치(develop)에 있는 정의**대로 실행된다(GitHub 2025-12-08 변경 이후 base와 무관하게 기본 브랜치). 그래서 PR이 `release-gate.yml`을 고쳐도 그 PR의 판정은 바뀌지 않는다. 게이트를 바꾸려면 먼저 별도 PR로 develop에 넣어야 한다. 머지 뒤에는 `deploy.yml`이 계보를 한 번 더 확인한다(3절).

## 2. 워크플로와 실행 범위

| 이벤트 | ci `verify` | `release-gate` | deploy `preflight` | deploy `deploy`(GCP 인증) |
| --- | --- | --- | --- | --- |
| PR → develop (같은 저장소/fork) | 실행 | — | — | — |
| PR → main | 실행 | 실행 (`pull_request_target`, develop의 정의, develop@같은 저장소만 통과) | — | — |
| push develop | 실행 | — | — | — |
| push main | `deploy.yml` 안에서 실행 | — | 실행 | 활성화 + HEAD + develop 릴리스 머지일 때만 |
| 태그, workflow_dispatch, 기타 브랜치 | — | — | — | — |

- `ci.yml`: `permissions: contents: read`, 시크릿·OIDC·environment 없음, `persist-credentials: false`. Node 22 → `npm ci` → `npm run typecheck` → `npm run db:migrate` → `npm test` → `npm run build`. DB는 job 안의 `postgres:16-alpine` 서비스 컨테이너(`yggdrasil_test_ci`, `scripts/test-db-target.mjs`의 localhost + `yggdrasil_test_*` 규칙을 만족)라 실행마다 비어 있다.
- `release-gate.yml`: `pull_request_target`, `permissions: {}`. PR 코드를 체크아웃하거나 실행하지 않고 PR 메타데이터만 본다. 이 조건이라 `pull_request_target`이 안전하다.
- `deploy.yml`: 워크플로 기본 권한 `{}`. `id-token: write`는 `deploy` job에만 있다. 그 job만 environment `production`(배포 브랜치 main 한정)에 들어간다.

## 3. 배포 순서 (`deploy.yml`)

워크플로 전체가 `concurrency: deploy-production`(cancel-in-progress false)으로 직렬화된다. 진행 중인 실행은 취소되지 않는다. 대기 중인 오래된 실행은 더 새 실행이 들어오면 대기열에서 대체된다.

1. **verify** — `ci.yml`을 그대로 호출해 main의 머지 커밋을 다시 검증한다.
2. **preflight**(인증 없음) — 저장소 변수 `DEPLOY_ENABLED=true`와 `GCP_PROJECT_ID`·`GCP_WIF_PROVIDER`·`GCP_DEPLOY_SA`가 모두 있어야 진행한다. 하나라도 없으면 경고와 요약에 "deploy skipped"를 남기고 끝난다(`deploy` job은 skipped, GCP 호출 0, 운영 영향 0). 설정이 있으면 `deploy-cloud-run.sh guard`가 두 가지를 확인한다.
   - 이 SHA가 지금 `main` HEAD인가. 아니면 deploy job 없이 끝난다(environment 배포 기록 없음).
   - 이 SHA가 두 부모 merge commit이고 병합된 쪽이 `develop`에 포함되는가(릴리스 계보). 아니면 **실패**한다. PR 검사 결과와 무관하게 머지된 결과 자체를 본다.
3. **deploy**
   1. Workload Identity Federation으로 단기 토큰을 받는다(`google-github-actions/auth`). 키 파일·장기 자격 증명은 없다.
   2. 이미지 `asia-northeast3-docker.pkg.dev/<PROJECT>/yggdrasil/yggdrasil:<커밋 SHA 40자>`를 빌드·푸시한다. `gha-creds-*.json`은 `.dockerignore`로 이미지에서 제외된다.
   3. `deploy-cloud-run.sh release`:
      - HEAD 재확인. 빌드 중 main이 앞서 갔으면 **exit 1 "superseded — NOT deployed"**. production 배포 기록이 success로 남지 않고 failure로 남는다. 그래서 이슈 근거도 미배포로 기록된다. 더 새 실행이 대기열에 있으므로 그 실행이 배포한다. 오래된 실행이나 재실행은 최신 배포를 덮지 못한다.
      - 현재 트래픽 100% 리비전 = **롤백 지점**. 트래픽이 나뉘어 있으면 중단한다.
      - **백업 Job** 실행 후 완료 대기. 실패하면 중단한다. 새 리비전이 뜨지 않았으니 마이그레이션도 시작되지 않는다.
      - `gcloud run deploy --no-traffic --tag c-<sha12>`: 후보 리비전. 컨테이너가 `db:migrate` 후 서버를 띄우므로 마이그레이션이 실패하면 리비전이 Ready가 되지 않고 명령이 실패한다. 트래픽은 롤백 지점에 그대로 있다.
      - 후보 태그 URL에 **스모크**. 실패하면 트래픽을 옮기지 않고 중단한다.
      - 트래픽 100%를 후보로 옮기고 서비스 URL에 스모크. 실패하면 **자동 롤백**(이전 리비전 100%) 후 다시 스모크. 롤백 성공은 exit 1(배포 실패), 롤백이나 재확인 실패는 exit 2(`ROLLBACK FAILED`)로, 둘 다 job 실패다.

스모크(`smoke.sh`, 자격 증명 없음, 응답 본문은 출력하지 않음, URL에 비밀을 넣지 않음 — Cloud Run 요청 로그에 경로가 남는다). 요청마다 **한 번만** 시도한다(재시도로 녹색을 만들지 않는다). curl이 비정상 종료하면(예: 상태 줄 뒤 전송 오류 exit 18) 상태 코드가 맞아도 실패다.

| 검사 | 기대 |
| --- | --- |
| `GET /api/health` | 200, `"ok":true` |
| `GET /` | 200, SPA 셸(`id="root"`) |
| `GET /api/config` | 200, `supabaseUrl`(`https://…`)과 `supabaseAnonKey`가 모두 비어 있지 않음(비밀 바인딩 확인) |
| `GET /api/todos/today`(토큰 없음) | 401(인증 미들웨어 동작) |
| `GET /api/share/<임의 32자 토큰>` | 404 `Not found`. 토큰 형식이 맞아 실제로 `documents`를 조회한다. DB·테이블 장애면 500 |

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
   | SA `yggdrasil-deploy` | `roles/iam.workloadIdentityUser`(위 저장소 principalSet만). 서비스 `yggdrasil`에만 `roles/run.developer`. Job `yggdrasil-backup`에만 `roles/run.jobsExecutor` + `roles/run.viewer`(`--wait`의 실행 상태 조회). AR 저장소 `yggdrasil`에만 `roles/artifactregistry.writer`. 런타임 SA `yggdrasil-run`에만 `roles/iam.serviceAccountUser`. 프로젝트 범위 역할·Secret Manager·DB 접근 없음 |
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
5. 첫 릴리스 뒤 소유자가 브라우저에서 기존 공유 링크 하나를 열어 본문이 보이는지 확인한다. 실제 공유 문서 읽기는 토큰이 URL에 들어가므로 자동 스모크에 넣지 않는다.
6. 리소스 단위 권한(서비스·Job 바인딩)으로 `run deploy`·`update-traffic`·`jobs execute --wait`가 되는지는 첫 실행에서 확인한다. 권한 오류가 나면 배포는 실패로 멈추고 트래픽은 그대로다. 그때 부족한 권한만 같은 리소스에 추가한다.

## 7. 수동 배포 대체 절차

Actions가 동작하지 않을 때만 쓴다. 소유자 맥, `CLOUDSDK_ACTIVE_CONFIG_NAME=personal`.

```sh
gh variable set DEPLOY_ENABLED -R borobong2/yggdrasil --body false   # 새 실행이 배포하지 않게
gh run list -R borobong2/yggdrasil --workflow deploy.yml --status in_progress   # 이미 도는 실행은 위 변수로 멈추지 않음
gh run cancel -R borobong2/yggdrasil <RUN_ID>                                    # 필요하면 취소(트래픽 전환 전 단계에서만 안전)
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

`DEPLOY_ENABLED=false`는 **새 배포만 막는다**. 이미 도는 배포 실행도, 앱의 쓰기도 멈추지 않는다. 그래서 쓰기는 서비스 공개 호출 권한을 잠시 거둬서 막는다. 그동안 브라우저·MCP·웹훅·브리핑 호출은 모두 403이다.

```sh
export P=yggdrasil-ws S=yggdrasil REGION=asia-northeast3
gh variable set DEPLOY_ENABLED -R borobong2/yggdrasil --body false                 # 1) 새 배포 차단
gh run list -R borobong2/yggdrasil --workflow deploy.yml --status in_progress       #    도는 실행이 없을 때까지 대기/취소
gcloud --project $P run services remove-iam-policy-binding $S --region $REGION --member allUsers --role roles/run.invoker   # 2) 쓰기 차단
curl -s -o /dev/null -w '%{http_code}\n' "$(gcloud --project $P run services describe $S --region $REGION --format='value(status.url)')/api/health"   #    403 확인
# 3) 앱을 복원할 스키마와 맞는 리비전으로 (7절 수동 롤백)
scripts/backup/backup.sh                                                             # 4) 지금 상태 보존(사고 분석용)
gcloud --project $P storage ls gs://$P-db-backups/                                   # 5) 복원할 덤프 선택·내려받기
gcloud --project $P storage cp gs://$P-db-backups/yggdrasil-<시각>.dump /tmp/restore.dump
# 6) 리허설: 격리 DB(localhost, yggdrasil_test_*)에 같은 덤프 복원 — 운영과 같은 명령
DATABASE_URL=<격리 DB URL> scripts/backup/restore-db.sh /tmp/restore.dump
read -rs DATABASE_URL && export DATABASE_URL                                         # 7) 운영 복원(session pooler URL)
scripts/backup/restore-db.sh /tmp/restore.dump
SMOKE_BEARER="$(gcloud auth print-identity-token)" scripts/ci/smoke.sh "<서비스 URL>"  # 8) 닫힌 상태에서 검증
gcloud --project $P run services add-iam-policy-binding $S --region $REGION --member allUsers --role roles/run.invoker      # 9) 재개방
scripts/ci/smoke.sh "<서비스 URL>"; rm /tmp/restore.dump; unset DATABASE_URL
```

`restore-db.sh` 동작 (exit 0이 아니면 DB는 복원 전 그대로다):

1. **DB에 붙기 전 덤프 검사**: `public` 테이블과 비어 있지 않은 `drizzle.__drizzle_migrations`가 둘 다 있어야 한다. `public`만 담긴 덤프 같은 불완전한 백업은 여기서 거부한다. 덤프의 마이그레이션 수가 지금 DB보다 적은 것은 허용한다. 잘못된 마이그레이션을 되돌리는 것이 복원의 주된 이유이기 때문이다.
2. 이후는 **한 트랜잭션**(`psql --single-transaction`, `ON_ERROR_STOP`)이다. 어느 단계든 실패하면 전부 롤백된다.
   - **범위 판정(지우기 전)**: 지울 객체에서 출발해 CASCADE와 같은 방식으로 `pg_depend`를 끝까지 따라간다. 닿는 객체가 앱 소유가 아니면 그 목록을 출력하고 중단한다(`objects outside public/drizzle depend on app objects and would be removed: …`). 앱 소유란 `public`/`drizzle` 안에 있거나, 앱 객체에만 딸린 객체(toast, 앱 뷰의 rule 등)를 말한다. 다른 스키마의 뷰·FK·컬럼 기본값·트리거, 확장이 여기에 걸린다. 객체 종류를 하나씩 나열하지 않으므로 새 종류의 의존도 같은 판정을 받는다. 걸린 의존성은 운영자가 의도적으로 정리한 뒤 다시 실행한다.
   - **외부 지문**: 같은 시점에 `public`/`drizzle` 밖의 카탈로그 상태를 이름 기준으로 기록한다. 대상은 다음과 같다.
     - 다른 스키마의 객체(관계·함수·타입)와 앱 객체에 대한 의존 전부
     - 교체되는 테이블(`public`·`drizzle`)의 publication 멤버십
     - 모든 ACL: 테이블·컬럼·함수·타입·스키마·DB·언어·FDW·서버·large object·파라미터, 기본 권한
     - 역할과 역할 멤버십, 확장, event trigger
     - 다른 스키마 테이블의 행은 비교하지 않는다.
     - 카탈로그 행 전체의 해시는 쓰지 않는다. 행에는 OID와 통계 컬럼(`relpages`, `reltuples`, `relfrozenxid` 등)이 섞여 있어, 실제 변화가 없어도 복원이나 autovacuum만으로 불일치가 난다. 그래서 이름과 권한만 비교한다.
   - `public` 안의 객체(테이블·뷰·시퀀스·함수·타입)와 `drizzle` 스키마를 지운다. `public` 스키마 자체와 그 권한·기본 권한은 남긴다. 그래서 백업 뒤 생긴 테이블·컬럼·행이 있어도 복원된다. `pg_restore --clean`은 이 경우 `cannot drop schema public`으로 실패한다.
   - 덤프를 적용한다. pg_restore 17이 넣는 `SET transaction_timeout`은 17 미만 서버가 거부하므로 그 줄만 뺀다. 덤프의 publication 멤버십 항목은 쓰지 않는다.
   - **publication 재등록**: 복원 전 교체되는 테이블(`public`·`drizzle`)의 publication 멤버십(Supabase realtime 등)을 같은 스키마·테이블 이름, 같은 컬럼 목록·행 필터로 다시 등록한다. 멤버십은 백업이 아니라 이 DB의 설정이기 때문이다. 그 테이블이 덤프에 없으면 실패하고 롤백된다.
   - **커밋 전 확인**: `public` 테이블 목록과 마이그레이션 행 수가 덤프와 같아야 한다. 외부 지문이 복원 전과 같아야 한다. 다르면 `lost …`/`new …` 목록을 출력하고 롤백한다. 복원 중 event trigger가 다른 스키마를 바꾼 경우도 여기서 걸린다.
   - 서버는 PostgreSQL 15 이상이어야 한다(publication 컬럼 목록·행 필터 카탈로그).
3. `--no-privileges`라 테이블 GRANT는 복원하지 않는다. 리허설(6)과 닫힌 상태 스모크(8)로 앱 접근을 확인한 뒤 연다.
4. `drizzle` 이력도 같이 복원된다. 그래서 이후 배포의 `db:migrate`가 빠진 마이그레이션을 다시 적용한다. 그 마이그레이션이 문제였다면 먼저 고친 뒤 다시 릴리스한다.

## 9. 실패·복구 연습 (운영 접근 없이)

| 시나리오 | 방법 | 기대 결과 |
| --- | --- | --- |
| 오래된 SHA(guard skip / 배포 중 superseded 실패), 백업 실패, 마이그레이션/기동 실패, 후보 스모크 실패, curl 전송 오류, 승격 후 스모크 실패, 승격 실패, 롤백 실패, 롤백 후 재확인 실패, 트래픽 분할, SHA 아닌 이미지 태그 | `test/deploy-scripts.test.ts` — 가짜 `gcloud`/`curl`로 `deploy-cloud-run.sh` 실행, 호출 순서·트래픽 상태·종료값 대조 | 중단·미배포(1, 트래픽 불변) / 롤백(1, 이전 리비전) / `ROLLBACK FAILED`(2). 출력에 비밀 표식 없음 |
| 릴리스 계보 | 같은 테스트, 실제 git 저장소(bare origin): develop 머지 / feature 머지 / 직접 커밋 / 오래된 SHA | deploy=true / exit 1 / exit 1 / deploy=false |
| 스모크 정합 | 실제 앱(`createApp`)에 `smoke.sh`: 정상, `documents` 테이블 실제로 끊기(rename), 빈 anon key | 5/5 ok / `FAIL db-share-lookup` / `FAIL config` |
| GCP 설정 계획 | `DRY_RUN=1 setup-gcp-cicd.sh`를 테스트로 고정 | 조건(repo·main·production), 역할 9개 정확히, 프로젝트 범위 바인딩 0, Job 스크립트가 저장소 파일과 동일 |
| 백업 + 복원 검사 | 격리 PostgreSQL 17에 마이그레이션 + 표식 행 → `cloud-run-backup.sh`(`PG_BIN` 로컬) → 빈 DB에 복원 | 덤프 1개, 표식·마이그레이션·테이블 수 일치. 원본 불가·복원 불가면 실패하고 덤프를 남기지 않음 |
| DB 복원 | `test/db-restore.test.ts`(임시 DB, 마이그레이션·표식·공백 이름 테이블 → 덤프): ① 새 테이블·컬럼·행 뒤 복원 ② `public`만 담긴 덤프 ③ 다른 스키마 뷰가 앱 테이블 참조 ④ 다른 스키마 컬럼 기본값이 `public` 시퀀스 사용 ⑤ `public` 테이블(컬럼 목록·행 필터)과 `drizzle` 이력 테이블이 publication 멤버 ⑥ 복원 중 event trigger가 다른 스키마에 테이블 GRANT / 컬럼 GRANT ⑦ 도중 실패하는 덤프 | ① 새 객체·행 제거, 표식·이력·스키마 권한 유지 ② exit 1, 접속 전 거부 ③④ exit 1, 객체 이름 출력, DB 그대로 ⑤ 성공, 두 멤버십·컬럼·필터 유지 ⑥ 각각 exit 1, 바뀐 ACL 출력, 권한·DB 그대로 ⑦ exit 1, DB 그대로. 재등록·지문 비교·범위 판정을 각각 빼면 테스트 실패 |
| 마이그레이션 실패 | 격리 DB에 깨진 마이그레이션 추가 후 `db:migrate && 서버 시작` | exit 1, 서버 미기동, 트랜잭션 롤백(이력·테이블 불변) |

## 10. GitHub 설정 (CI가 develop에 들어간 뒤 적용)

필수 검사 이름은 job 이름 `verify`, `release-gate`(GitHub Actions app id 15368)다.

**적용 순서**. 순서를 지키지 않으면 첫 릴리스 PR이 막힌다.

1. 이 브랜치를 develop에 머지한다. `pull_request_target`은 기본 브랜치(develop)의 정의만 실행하므로, develop에 들어가기 전에는 `release-gate`가 돌지 않는다.
2. develop ruleset을 적용한다(아래 첫 블록).
3. **`pull_request_target` 이벤트 허용**. 2026-12-02부터 공개 저장소에서는 이 이벤트가 기본 차단된다. 명시적으로 허용하는 Actions 정책이 없으면 `release-gate`가 실행되지 않는다. 허용 범위는 `release-gate.yml` 한 파일로 한정한다. 이 워크플로는 PR 코드를 체크아웃·실행하지 않고, 토큰 권한도 `{}`다.
   ```sh
   gh api repos/$R/actions/policies --jq '.'                       # 기존 정책 확인(total_count 0이면 플랫폼 기본값 = 차단)
   gh api -X POST repos/$R/actions/policies --input - <<'JSON'
   { "name": "allow pull_request_target for release-gate only", "enforcement": "active",
     "conditions": { "workflow_path": { "include": [".github/workflows/release-gate.yml"], "exclude": [] } },
     "rules": [ { "type": "restrict_action_events", "parameters": { "allowed_events": ["pull_request_target"] } } ] }
   JSON
   ```
   이 정책이 다른 이벤트까지 막지 않는지는 4단계에서 `verify`(pull_request)도 함께 돌았는지로 확인한다. 막혔다면 `allowed_events`에 그 이벤트를 추가하지 말고 정책을 지운 뒤 Policy insights를 보고 다시 설계한다.
4. **보고 확인**: develop → main PR을 열되 머지하지 않는다. 그 PR의 최신 head에 `release-gate`(성공)와 `verify`가 실제로 보고되는지 확인한다: `gh pr checks <PR>`. 기능 브랜치 → main 검증 PR도 열어 `release-gate` 실패가 보고되는지 본다. 보고되지 않으면 필수 검사로 지정하지 않는다. 릴리스는 대기 상태로 남긴다.
5. 4단계가 통과한 뒤에만 main ruleset(필수 검사 + 직접 push 금지), production environment, Actions 기본 권한을 적용한다. 그다음 아래 사례로 확인한다.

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
- **출처 통제의 한계(미적용 항목)**: 필수 검사는 이름(`release-gate`)과 GitHub Actions 앱으로만 고정된다. 그래서 같은 이름의 job을 가진 새 워크플로를 PR이 추가하면 그 검사 결과도 같은 이름으로 보고된다. 이렇게 PR이 스스로 성공 검사를 만드는 것은 GitHub 개인 저장소에서 막을 수 없다.
  - 막는 수단은 셋이다. 조직 ruleset의 "Require workflows to pass", push ruleset의 경로 제한(`.github/**`), 다른 계정의 필수 승인(CODEOWNERS)이다. 앞의 둘은 조직/유료 기능이고, 승인자는 이 저장소에 한 명뿐이다.
  - 대신 두 겹으로 막는다. ① 게이트 정의는 `pull_request_target`으로 기본 브랜치(develop)에서 읽는다. 검사 대상 PR이 바꾼 정의는 적용되지 않는다. ② 배포 직전 `deploy.yml` guard가 머지 결과의 계보(develop 병합)를 다시 확인한다.
  - 남는 우회는 같은 PR이 `deploy.yml`까지 바꾸는 경우다. 이는 diff에 그대로 드러나므로 리뷰에서 막는다. 다른 계정이 생기면 `main` ruleset의 `required_approving_review_count`를 1로 올리고 `.github/` CODEOWNERS를 둔다.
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
