# Server-managed record transitions (opt-in)

A server can opt **existing** tenant-owned records into declared transitions using `createMosaicServer({ lifecycle: … })`. No configuration means no lifecycle endpoint and no change to existing CRUD. This API is for a trusted application service, not a source of tenant identities from the caller.

For example, provision `org` and `request` via the normal entity registry/migration flow. Define `request.tenantId` as a required reference to `org` and `request.state` as a required enum (`pending`, `approved`, `rejected`). The authenticated operator needs the entity's read and update permissions **and** a named role in the chosen tenant:

```ts
lifecycle: {
  tenantEntity: 'org',
  actions: [{
    id: 'approve', entity: 'request', stateField: 'state',
    from: ['pending'], to: 'approved', roles: ['reviewer'],
    context: { actor: 'authenticated-user', tenant: 'authenticated-tenant', tenantField: 'tenantId' }
  }],
  resolveMembership: async (tx, actorId) => {
    // The application owns this server-only membership table.
    // One active tenant per actor in this example. Lock the current membership
    // so concurrent revocation cannot race its authorization decision.
    const result = await tx.query<{ tenantId: string; roles: string[] }>(
      'SELECT tenant_id AS "tenantId", roles FROM app_active_memberships WHERE user_id = $1 FOR SHARE',
      [actorId],
    );
    return result.rows[0] ?? null;
  },
}
```

Send a signed-in `POST /api/lifecycle/approve/<record-uuid>` with `Content-Type: application/json` and `{"requestId":"<new UUID>"}`. Keep the UUID for retries of the same intent. A success returns the record ID, action, before/after states, and whether this was a replay. A different intent with an invalid source state returns 409. A record outside the actor's tenant or soft-deleted returns 404. The update and named audit event commit or roll back together. The replay receipt is scoped to the actor, tenant, entity, action and record; retaining the audit row retains the receipt.

**Audit visibility:** workflow events use the existing platform-wide audit log; `audit:read` is an operator permission, not a tenant permission. Do not grant it to tenants or expose this log as tenant history. These entries have no dedicated tenant column. A tenant-scoped, queryable history is separate work. Workflow authorization re-reads and locks both the account and its global role grants in the transaction, independently of pre-transaction authentication.

**Rollout boundary:** enable the same configuration on every API instance before exposing managed data. Generic data CRUD and reference expansion are disabled for the configured tenant and workflow entities, including for admins. Provide dedicated scoped list/create/update endpoints appropriate to your app; clients cannot safely use the old unscoped endpoints for these entities. Existing custom endpoints, importers, direct database access, and all related records still need their own policies. Keep membership provisioning trusted and do not expose it through generic CRUD. This does not introduce general multi-tenant isolation, generate workflow UI, send notifications, or publish a framework release. Release the compatible Core and Server versions together.
