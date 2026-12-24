// SQL aliases c (calls) and q (optional Dialler queue). MaxoTel routes directly
// to the addressed extension and never inherits a Dialler queue setting.
export const preparationAllowedSql = `(
  (c.source='maxotel' and c.state='received')
  or (c.source<>'maxotel' and c.state='queued' and coalesce(q.prepare_media_enabled,false))
)`;
