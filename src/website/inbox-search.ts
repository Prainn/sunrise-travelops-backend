// Both inboxes supply only text visible to the current user. The count can
// stop at the first hit. Only the page projection needs the newest excerpt.
export function inboxSearchSql(
  params: unknown[],
  keyword: string,
  fields: string[],
  messages: string,
) {
  const term = '$' + params.push(keyword);
  const position = (field: string) => `strpos(lower(${field}),lower(${term}))`;
  const matches = `SELECT body,occurred_at,sort_id,part FROM (${messages}) texts
    WHERE ${position('body')}>0`;
  const contains = (field: string) => `${position(field)}>0`;
  const metadata = fields.map(contains).join(' OR ');
  return {
    contains,
    filter: `(${metadata} OR EXISTS (${matches}))`,
    snippet: `(SELECT
        CASE WHEN pos>9 THEN '…' ELSE '' END ||
        substr(body,greatest(1,pos-8),least(8,pos-1)+length(${term})+64) ||
        CASE WHEN length(body)>=pos+length(${term})+64 THEN '…' ELSE '' END
      FROM (SELECT body,${position('body')} AS pos FROM (${matches}) hits
        ORDER BY occurred_at DESC,sort_id DESC,part LIMIT 1) latest)`,
  };
}
