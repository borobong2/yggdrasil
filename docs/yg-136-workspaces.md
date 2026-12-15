# YG-136 다중 공간 — 생성·전환, 기존 개인 공간 보존

## 모델

- 공간(space) id = 모든 데이터 테이블의 `owner_id` 값. 행위자(actor) = 세션/PAT로 인증된 사용자 id.
- 개인 공간: `id = 사용자 id`. 기존 데이터가 그대로 각자의 개인 공간이다(데이터 이동·복사 없음, 기존 id·링크·PAT·MCP 그대로). `spaces`·`space_members`(owner, scope all) 행은 첫 요청 때 생성.
- 공유 공간: 새 uuid, 만든 사람이 owner. 같은 계정이 여러 개 만든다. 생성 시 `app_owners`에도 id를 넣는다(문서·DB FK).
- 활동 기록은 `owner_id = 공간`, `actor_id = 행위자`.

## 요청 → 공간 (`src/server/spaces.ts` `spaceAuth`, ownerAuth·ownerOrPat 안에서 실행)

- `X-Yggdrasil-Space: <uuid>`. 없으면 개인 공간. 활성 멤버 행(미회수, 공간 미보관)이 없거나 uuid가 아니면 **404**(존재 비노출).
- 응답: `Cache-Control: private, no-store`, `Vary: Authorization, X-Yggdrasil-Space`, `X-Yggdrasil-Space: <해석된 공간>`.
- 개인 전용(captures·제안·delivery plan·plan 수락, PAT, GitHub, briefing, review, todo bulk, `/mcp`): 행위자 자신의 개인 공간(`id = 행위자`, 활성 owner)에서만. 그 외 → 404.
- PAT: 모든 라우트에서 소유자 개인 공간만. 다른 공간 헤더 → 404. `/api/spaces*`는 세션 전용.
- 기본 거부: 데이터 라우트는 공간 owner만. owner가 아닌 멤버는 `SPACE_AWARE`(`GET /api/spaces/current`) 밖에서 전부 404.
- `GET /api/spaces`(내 공간 목록, 개인 먼저), `POST /api/spaces {name}`은 사용자 수준: 공간 헤더를 보지 않는다.

## 클라이언트 (`src/client/space.ts`)

- 탭 공간: 해시 접두 `#s/<spaceId>/<앱 해시>` + 탭별 `sessionStorage`. 개인 공간은 접두 없음(기존 링크 호환). 접두 없는 링크로 열면 개인 공간, 해시 없는 URL은 탭의 공간 유지.
- 앱 내 이동(`href="#/today"` 등)은 접두를 다시 붙인다. 뷰는 `appHash()`로 접두 없는 해시를 읽는다.
- `window.fetch` 래퍼 한 곳이 `/api/*`·`/files/*`에 헤더를 붙이고, 응답 공간이 탭 공간과 다르면 버린다(공개 링크 `/api/share/*` 제외).
- 전환·생성 = sessionStorage·해시 기록 후 새로고침: 캐시·선택·drawer 초기화. 문서 미저장 편집은 기존 pagehide keepalive 저장으로 원래 공간에 저장된다.
- 상단(데스크톱 사이드바, 모바일 헤더·더보기)에 공간 이름 + 역할. 개인 전용 탭(인박스·회고)과 설정(PAT·GitHub·브리핑)은 자기 개인 공간에서만 보인다.
- 열 수 없는 공간 링크 → "접근할 수 없는 공간" 화면(자동 이동 없음, "내 공간으로" 버튼). 개인 공간이 없는 사용자는 첫 멤버 공간을 연다.

## 마이그레이션 `0027_workspaces`

새 테이블만 추가: `spaces`, `space_members`, `space_grants`, `space_invites`, `space_audit`(모두 RLS). 기존 테이블·행 변경 없음.
롤백: 다섯 테이블 DROP + `drizzle.__drizzle_migrations`의 `created_at = 1797400000000` 행 삭제. 공유 공간에 쓰인 데이터 행(`owner_id = 공유 공간 id`)과 그 `app_owners` 행은 남지만 어느 요청에서도 보이지 않는다.
