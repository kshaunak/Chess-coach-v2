# Security Specification — Chess Coach Cloud Persistence

## Data Invariants
1. Every document lives strictly under `/users/{userId}/...` and carries an `ownerId` matching both the path wildcard `userId` and `request.auth.uid`.
2. Unauthenticated users cannot read or write any document.
3. Authenticated users cannot read, list, create, update, or delete another user's documents.
4. All writes require `request.auth.token.email_verified == true`.
5. All document IDs match `^[a-zA-Z0-9_\-]+$` and are `<= 128` characters.
6. Every string field has an explicit `.size()` upper bound; every array field has an explicit `.size()` upper bound and checks element type when non-empty.
7. `ownerId` and `createdAt` are immutable on update; `createdAt == request.time` on create and `updatedAt == request.time` on both create and update.
8. Unknown/shadow fields are rejected on create (`hasOnly`) and update (`affectedKeys().hasOnly`).

## Dirty Dozen Adversarial Payloads
1. **Cross-user read**: User B attempts `get /users/userA/games/chesscom_1` → DENIED.
2. **Cross-user list**: User B attempts `list /users/userA/games` → DENIED.
3. **Owner spoofing on create**: User A creates `/users/userA/games/chesscom_1` with `ownerId: "userB"` → DENIED.
4. **Shadow field injection**: User A creates `/users/userA/profile/settings` with extra field `isAdmin: true` → DENIED.
5. **Unverified email write**: User A with `email_verified: false` writes to `/users/userA/games/chesscom_1` → DENIED.
6. **ID poisoning**: User A writes `/users/userA/games/${"a".repeat(200)}` → DENIED.
7. **PGN resource exhaustion**: User A writes `/users/userA/games/chesscom_1` with 100 KB `pgn` string → DENIED.
8. **Invalid enum value**: User A writes `/users/userA/games/chesscom_1` with `result: "cheated"` → DENIED.
9. **Client timestamp forgery**: User A creates `/users/userA/notes/g1_2` with `createdAt` set to a past client date instead of `request.time` → DENIED.
10. **Immutable field mutation**: User A updates `/users/userA/games/chesscom_1` changing `ownerId` or `createdAt` → DENIED.
11. **Unbounded array injection**: User A creates `/users/userA/analyses/chesscom_1` with 200 items in `flaggedMoves` → DENIED.
12. **Blanket query bypass**: User A queries `/users/userA/games` without matching `ownerId` → DENIED by rule check `resource.data.ownerId == request.auth.uid`.
