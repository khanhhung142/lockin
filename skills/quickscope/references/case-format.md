# Quickscope case format

A case is one answered question kept as a regression test for the skill.
It lives in the project, never in the lockin repo: `<project>/.scratch/quickscope/cases/<yyyymmdd>-<slug>.md`.
The refs are pinned SHAs, so the expected answer stays true however far the branch moves.

Only cases with `Status: confirmed` enter an eval.
A case becomes confirmed when the user confirms the answer, or when every expected claim was checked by hand or reached **test** or **live** level.
A correction from the user is the most valuable case: the wrong claim becomes a trap.

## Template

```markdown
# <question in a few words>

Status: unconfirmed | confirmed
Asked: <yyyy-mm-dd>, by <role>, about <environment>

## Question

<the question exactly as asked>

## Refs

- <repo>@<branch> <short sha>

## Expected claims

1. <claim in plain words> - `<file:line>` - <level>

## Traps

- <a wrong claim an answer must not make> - why it is wrong, with `<file:line>`
```

## Example (fictional)

```markdown
# Rate limit resets after a failed login

Status: confirmed
Asked: 2026-01-10, by support, about prod

## Question

If a user fails login 5 times, are they locked out for good?

## Refs

- shop-api@main a1b2c3d

## Expected claims

1. Five failures in 15 minutes lock the account for 30 minutes, then it unlocks itself - `auth/limit.go:42` - test
2. A successful login resets the count - `auth/limit.go:58` - code

## Traps

- "Support must unlock the account by hand" - the unlock is a TTL, `auth/limit.go:47`
```
