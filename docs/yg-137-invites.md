# YG-137 공간 멤버 — 초대·수락·역할 변경·즉시 회수

스키마 변경 없음(`space_invites`·`space_members`·`space_grants`·`space_audit`는 0027에 있다).

## 초대 (`src/server/invites.ts`)

- 소유자만 만든다. 이메일 고정 + 역할(editor/viewer, 기본 viewer) + 범위(기본 `selected`, 대상 0개) + 만료(기본 7일, 1~30일).
- 토큰은 32바이트 무작위. 생성 응답에 한 번만 평문, DB에는 sha256 해시만. 링크 `/#invite/<token>`.
- **아무것도 발송하지 않는다.** 소유자가 링크를 복사해 직접 전달한다.
- 같은 공간·이메일의 대기 초대는 1개: 새 초대가 이전 것을 폐기한다(감사 `invite.revoke`, reason `replaced`). 이미 활성 멤버인 이메일 → 409(역할 변경으로 처리).
- 초대에 대상(`grants: [{type,id}]`)을 넣을 수 있다. 이 공간에 실제로 있는 대상만 받는다(`validGrantTargets`, 아니면 400).

## 수락

- `POST /api/spaces/invites/accept {token}`: 사용자 수준(공간 헤더를 보지 않음, 초대가 공간을 정한다).
- 한 번의 `UPDATE … WHERE token_hash AND email = 로그인 이메일 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() AND 공간 미보관 RETURNING`으로 원자적 소비. 같은 토큰 동시 요청은 하나만 성공.
- 이미 활성 멤버면 트랜잭션 전체를 되돌린다(초대는 미사용 그대로).
- 이메일 인증(`email_confirmed_at`)은 allowlist 여부와 무관하게 필수다. 인증 상태는 `user.emailVerified`로 수락까지 전달된다.
- 모르는 토큰·재사용·폐기·만료·다른 계정·미인증 이메일은 모두 같은 `404 {"error":"Invite not found"}`. 실패한 수락은 초대·멤버·감사를 바꾸지 않는다.
- 수락하면 초대의 역할·범위로 멤버가 된다(회수됐던 멤버 행은 되살린다). 초대의 대상 가운데 지금도 공간에 있는 것만 `space_grants`로 복사한다.

## 멤버 관리 (`src/server/members.ts`, 소유자 전용)

현재 공간(`X-Yggdrasil-Space`) 기준이다. `SPACE_AWARE`에 owner로 등록돼 있고, 핸들러도 `isOwner`를 다시 확인한다. 멤버(비소유자)는 404.

| 경로 | 동작 |
| --- | --- |
| `GET /api/spaces/current/members` | 활성 멤버(소유자 먼저): userId·email·role·scope·grantCount |
| `PATCH /api/spaces/current/members/:userId {role?, scope?}` | 역할(editor/viewer)·범위(all/selected) 변경 |
| `DELETE /api/spaces/current/members/:userId` | 회수: `revoked_at` 설정, 그 사람의 `space_grants` 삭제 |
| `GET/POST /api/spaces/current/invites`, `DELETE …/invites/:id` | 초대 목록(토큰·해시 없음)·생성·폐기 |
| `GET /api/spaces/current/audit` | 변경 기록(최신순, 행위자·대상 이메일 포함) |

- 소유자 행은 강등·회수할 수 없다(400). 소유권 이전은 범위 밖이다.
- 회수는 즉시 적용된다. 공간 해석이 매 요청 DB를 확인하므로 다음 요청부터 404다. 재초대는 새 초대로만 하며, 회수 때 grants를 지웠으므로 옛 범위가 되살아나지 않는다.
- 감사 종류: `invite.create`, `invite.revoke`, `invite.accept`, `member.role`, `member.scope`, `member.revoke`. 한 트랜잭션 안의 여러 기록은 `clock_timestamp()`로 순서를 지킨다.
- 공개 링크 생성·해제와 연동 설정은 원래 소유자 전용이다(공개 링크 = SPACE_AWARE owner, GitHub·PAT·브리핑 = 개인 전용).
- 멤버의 데이터 접근은 아직 열지 않았다. 범위 판정이 들어올 때까지 데이터 라우트는 비소유자에게 404다.

## 로그인 허용 (`src/server/auth.ts`)

- `YGGDRASIL_ALLOWED_EMAILS`는 그대로 허용한다.
- 목록 밖 사용자는 두 조건을 모두 만족할 때만 **게스트**(`user.guest`)로 로그인한다.
  - Supabase가 이메일을 인증했다(`email_confirmed_at`).
  - 수락 가능한 초대 대상이거나, 다른 사람 공간의 활성 멤버다. 자기 개인 공간은 치지 않는다.
- 이 조건은 매 요청 확인한다. 회수·만료·폐기로 마지막 근거가 사라지면 로그인 자체가 끝나 모든 요청이 401이다(공간 404보다 엄격). 로그인이 유지되는 사용자(allowlist 안, 또는 다른 멤버십·유효 초대 보유)는 회수된 공간만 404다.
- 게스트는 다음을 할 수 없다.
  - 개인 공간: 만들지 않는다. 예전에 있던 개인 공간도 열 수 없다.
  - 공간 생성(403).
  - PAT(개인 전용 라우트라 404).
- 게스트도 막히지 않는 경로: `GET /api/spaces`(멤버 공간만), 초대 수락, 수락한 공간의 `GET /api/spaces/current`.
- `/api/spaces*` 인증 미들웨어는 한 번만 등록한다(`/api/spaces/*`가 `/api/spaces`도 잡는다). 요청마다 로그인 확인을 한 번만 한다.

## 클라이언트

- `#invite/<token>`은 로드 즉시 탭 `sessionStorage`로 옮기고 URL에서 지운다. 히스토리에 남지 않고, 로그인 리다이렉트 뒤에도 남는다. 이미 열린 탭에서 링크를 열면 새로고침해서 같은 처리를 한다.
- 로그인 후 대기 초대가 있으면 "공간 초대" 화면을 띄운다.
  - 수락하면 그 공간으로 전환한다.
  - 실패하면 이유를 구분하지 않는 안내를 띄운다.
  - "나중에"를 누르면 초대를 버린다.
- 설정 탭에 소유자에게만 "공간 멤버" 카드를 보여 준다.
  - 이메일·역할·만료·범위를 정해 초대하고, 링크는 한 번만 표시한다(복사 버튼).
  - 멤버 역할·범위 변경, 회수, 대기 초대 폐기, 지난 초대, 변경 기록.
  - "공간 전체" 공개(초대·멤버 모두)는 확인을 거쳐야 한다. 초대는 확인 체크박스, 멤버는 인라인 확인이다. 회수도 인라인 확인을 거친다.
- 개인 공간이 없는 사용자(게스트)에게는 "새 공간" 버튼을 숨긴다.
- API의 401은 `fetch` 래퍼가 `yggdrasil:unauthorized` 이벤트로 알린다. `useAuth`가 세션을 한 번 지우고 안내 문구와 함께 로그인 화면을 띄운다(모든 뷰가 내려가 데이터가 남지 않음). 자동 재시도는 없다.
