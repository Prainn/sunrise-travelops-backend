// Historical rows keep the original user ID even after soft deletion or username reuse.
// Both expressions are fixed SQL column references supplied by the caller.
export function userDisplayNameSql(userId: string, snapshot: string) {
  return `COALESCE((SELECT NULLIF(btrim(person.nickname),'') FROM users person WHERE person.id=${userId}),${snapshot})`;
}
