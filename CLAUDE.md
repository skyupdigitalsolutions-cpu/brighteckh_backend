# Brightech JMS — Build Guide for Claude Code

You are building the backend for **Brightech Job Management System**, an ERP for a
Bengaluru industrial-electronics **repair + sales** company. Stack is locked:
**NestJS (Fastify adapter) + PostgreSQL + Prisma-as-client**. Read this whole file
before writing code. These rules are not suggestions.

---

## 0. Golden rules (break these = broken system)

1. **SQL owns the schema. Prisma does not.** Tables, triggers and plpgsql functions
   live in `db/migrations/*.sql`. Prisma is a *generated typed client only*.
   - NEVER run `prisma migrate`, `prisma db push`, or let Prisma create/alter tables.
   - To change schema: write a NEW numbered SQL migration, then `npm run db:sync`.
   - `npm run db:sync` = migrate → `prisma db pull` → `prisma generate`.
2. **Transactions for anything multi-row or function-backed.** Counter allocation,
   equipment-group expansion, job creation, custody moves, stock moves — each runs
   inside `PgService.tx()`. Use the DB's plpgsql functions; don't reimplement them in TS.
3. **Auth is server-side, always.** Identity + role come from the authenticated
   session, NEVER from a request body/query. Apply `@Roles(...)` + `RolesGuard` on every
   protected route. The DB triggers also enforce ownership — both layers, not one.
4. **Never invent business rules.** If a rule isn't in this file or the DB, STOP and
   flag it as an open decision. Do not guess pricing, approvals, or numbering.
5. **Don't touch the migration SQL files.** `001`/`002` are client-reviewed. Corrections
   go in new migrations, never by editing these.
6. **Local DB only for build.** Never point this at Brightech's real server. The schema
   is "fresh empty staging only" — running it on a populated DB is forbidden.

---

## 1. Setup (run once)

```bash
cp .env.example .env
npm install
npm run db:up         # Docker Postgres on localhost:5433
npm run db:migrate    # 001 integrated BR01-05 (91 tbl) + 003 foundation (F1 masters + F2 ledger)
npm run db:pull       # introspect -> prisma/schema.prisma
npm run db:generate   # typed client
npm run start:dev     # GET http://localhost:3000/api/health -> { status: ok, db: up }
```

If health returns `db: up`, the foundation works. Then build modules in order.

---

## 2. Build order (strict)

Migration 003 now delivers the **Foundation** (F1 masters + F2 inventory ledger) that
was missing — built + live-tested. Build the API modules incrementally:

1. **Masters** module — DONE (src/modules/masters): Item + Assembly master, approve, BOM.
2. **Inventory** module — DONE (src/modules/inventory): the single-writer ledger.
3. **BR-02** module — inward → Job ID → assignment → SLA.
4. **BR-03** module — custody → inspection → material requirement.
5. **BR-04/05/06/07** write paths — now UNBLOCKED: call the inventory API (never touch
   balances directly).
6. **BR-08** (dispatch / challan / invoice / payment / closure) — DONE, migrations
   013/014, src/modules/br08. See §4d. Working calendar — DONE, migration 012,
   src/modules/calendar. See §4e.
7. **BR-09** (after-sales / warranty) — DONE, migrations 015/016, src/modules/br09 +
   BR-02 `POST /jobs/:id/repeat-link`. See §4f.
8. **BR-10** (management MIS + RBAC) — DONE, migration 017, src/modules/br10. See §4g.
9. **BR-11** (Sales & Supply / direct product sales) — DONE, migrations 018/019, src/modules/br11
   + BR-06 SALES_ORDER routes + BR-08 PRODUCT_SALES routes. See §4h.
10. **BR-12** (customer returns / RMA for BR-11 product sales) — DONE, migrations 029/030/031, src/modules/br12
   + BR-08 SALES_RETURN credit note / refund adapter + BR-11 replacement-outward adapter. See §4l.
11. **BR-13** (supplier returns & AP recovery) — DONE, migration 032, src/modules/br13 + BR-06 supplier-return source /
   replacement GRN + the SEPARATE BR-08 supplier-AP adapter. See §4m.

Each module: `*.module.ts`, `*.controller.ts`, `*.service.ts`, DTOs with
`class-validator`. Services use `PgService.tx()` for writes, `PrismaService` for
plain reads. Wire each module into `app.module.ts` as you finish it.

---

## 3. BR-02 API (build first)

Domain: one **inward receipt (JIN)** holds one or more **equipment groups** (an
assembly + qty); each group **expands** into N **equipment units**; each **verified**
unit gets one **Job ID** (per legal entity). Then assign an engineer. SLA timers run
off the working calendar.

Rules baked into the DB — respect them, don't fight them:
- **One Job ID per physical unit.** Never create Job IDs anywhere but here.
- **JIN and Job numbers are immutable** and allocated from per-company counters via a
  plpgsql function inside a transaction. Reject any caller-supplied number.
- **Photo-before-verify:** a unit cannot be verified without its inspection photo.
- **Company scoping:** every job-owning row must prove `(company_id, job_id)` belong
  together (triggers enforce; your DTOs must pass both).
- Warranty return = a NEW JIN + NEW Job with a repeat-link to the original.

Endpoints (suggested; confirm fields against introspected schema):
- `POST /inward-receipts` (PURCHASE) — create JIN header.
- `POST /inward-receipts/:id/equipment-groups` (PURCHASE) — add assembly + qty.
- `POST /equipment-groups/:id/expand` (PURCHASE) — tx: create N units.
- `POST /equipment-units/:id/verify` (PURCHASE) — tx: photo-gated → allocate Job ID.
- `POST /jobs/:id/assign` (PURCHASE) — assign engineer.
- `GET  /inward-receipts/:id`, `GET /jobs/:id` — detail reads (Prisma).

## 4. BR-03 API (build second)

Domain: engineer accepts custody → inspection session (time tracked) → versioned
inspection report → Purchase accepts/returns the report → engineer submits a
**material requirement** (parts + qty) **straight to Purchase**.

Rules baked into the DB:
- **Material request has NO approval gate.** Engineer submits → it lands in Purchase's
  inbox (`DRAFT → SUBMITTED → PROCESSING`). Do not build an approval step. The only
  review is on the *inspection report*.
- **Prereq chain:** material request is blocked unless a Purchase-ACCEPTED inspection
  version exists for that job, by the current accepted engineer.
- **Material lines require APPROVED items only** (via the item-catalog bridge).
- **Engineer edit-lock:** 1 working hour after submit, OR the moment Purchase starts
  processing — whichever first. After lock, changes go through a change-request that
  Purchase reviews. (Timer needs the working calendar — see blockers.)

Endpoints (suggested):
- `POST /jobs/:id/custody-ack` (ENGINEER)
- `POST /jobs/:id/inspection-sessions` + start/pause/resume/stop (ENGINEER)
- `POST /inspection-reports` / `:id/submit` (ENGINEER); `:id/review` (PURCHASE: accept/return)
- `POST /material-requests` / `:id/lines` / `:id/submit` (ENGINEER)
- `POST /material-requests/:id/change-requests` (ENGINEER) + review (PURCHASE)

---

## 4b. Foundation (F1 masters + F2 ledger) — migration 003

**Single-writer rule (non-negotiable):** ALL stock movement goes through the DB
function `fdn_post_movement` via the inventory API. BR-04/05/06/07 are consumers —
they NEVER update `fdn_inventory_balances` directly. The journal is append-only; the
balances are materialised under row lock inside the function; every call is idempotent
on its `idempotency_key`.

Inventory API (src/modules/inventory), all require `Authorization: Bearer <JWT>`; writes also `Idempotency-Key`
(auth: migration 011 + src/modules/auth — global JwtAuthGuard, `@Public()` opts out; see /api/docs "Auth"):
- `GET  /api/inventory/availability?company_id=&item_id=` → allocatable + per-location balances
- `POST /api/inventory/receipts`        (BR-06 GRN accepted line → MAIN/QUARANTINE)
- `POST /api/inventory/reservations`    (BR-05 job reservation; reduces allocatable)
- `POST /api/inventory/issues`          (BR-07 MAIN → ENGINEER_HELD)
- `POST /api/inventory/consumptions`    (BR-07 ENGINEER_HELD → CONSUMED)
- `POST /api/inventory/returns`         (BR-07 ENGINEER_HELD → MAIN after Purchase verify)
- `POST /api/inventory/supplier-returns`(BR-06 QUARANTINE → SUPPLIER_RETURN)
- `GET  /api/inventory/journal?company_id=&reference_id=` → traceability

Masters API (src/modules/masters): `POST /api/masters/items|assemblies`,
`/items/:id/approve`, `/assemblies/:id/approve`, `/assemblies/:id/bom`, `GET` lists.
Item/Assembly **code + class are immutable after insert** (trigger). Only APPROVED/ACTIVE
items can be transacted. Seed `fdn_code_dictionary` (from BR-01A workbook) before creating items.

**Still client-pending (don't hardcode):** working calendars, per-company role-code
activation, BR-08 invoice specifics. Items/suppliers seed as DRAFT → approved by authorised staff.

## 4c. BR-07 (repair/test/dispatch release) — migrations 009/010, src/modules/br07

Built + live-tested. No BR-07 draft schema existed; 009 is new (not client-reviewed).
- Issue converts ONE whole COMMITTED BR-05 reservation (ledger can't partially decrement
  a reservation), then closes the ledger reservation `CONSUMED` via
  `InventoryService.consumeReservation` so allocatable isn't double-counted.
  `br05_material_reservations` stays `COMMITTED` (its enum has no ISSUED value).
- Issue-row counters (consumed + returned + return-pending ≤ issued) are trigger-only.
- Test results are immutable; review/return-verify/dispatch-release check
  `role_code='PURCHASE'` in the DB as well as RolesGuard.
- Test-start SLA targets are data (`br07_test_sla_targets`); since migration 012
  `sla_instances.due_at = br07_test_sla_due(...)` from the working calendar and test start
  closes the clock as MET/BREACHED. Clock starts at repair-report submission, stops at
  test-cycle start. (NULL due_at only for a company with no active calendar.)
- `service_jobs.status` untouched (no approved repair/test enum values). No BR-08 rows.

**OPEN DECISIONS (BR-07, flagged, not resolved):**
1. Who issues material — built as PURCHASE only; Stores may need it.
2. Two-fail review cadence — built conservatively: once ≥2 fails, EVERY later FAIL needs
   its own Purchase review before the next cycle (vs one review after the 2nd fail).
3. Review decision `STOP` blocks further repair/test/handoff but has no downstream path
   (return-unrepaired / BER / scrap) — undefined.
4. Handoff does not block on unreconciled engineer-held material; it only snapshots
   `outstanding_engineer_held_qty`.
5. A FAIL does not force a new repair-report version before the next cycle.

## 4d. BR-08 (dispatch → DC → POD → invoice → payment → closure) — migrations 013/014, src/modules/br08

Built + live-tested. Rules are CLIENT-CONFIRMED (5 Nov 2026); items marked † were decided
with the client in the build session.
- Entities/prefixes are config on `legal_entities` (`doc_prefix`, `gstin`, `state_code`,
  address, bank): BLR = Brightech Industrial Automation Pvt Ltd / `BIAPL` / Karnataka 29;
  CHN = Brightech Engineering / `BE`. Prefix/state/GSTIN freeze once any BR-08 document exists.
  Admin edits via `PUT /api/br08/entity-profile` (SYSTEM_ADMIN). Invoicing is blocked until
  GSTIN, address and bank name/account/IFSC are filled.
- Numbering: per company, per Indian FY (Apr–Mar), `br08_fy_counters` + `br08_next_doc_number`,
  assigned by DB triggers (never caller-supplied): INV `BIAPL/496/26-27`, DC
  `417/BIAPL/NA/2026-27`, CN `CN/BIAPL/12/26-27` †.
- Dispatch batch + Job Work DC + POD: **PURCHASE** †. Dispatch is customer-owned equipment —
  NOTHING is posted to the inventory ledger. Jobs need a BR-07 dispatch release; one customer
  per batch; DC is issued in the same tx that marks the batch DISPATCHED.
- Tax invoice: **FINANCE** only. At-or-after dispatch (job must be in a DISPATCHED batch; since 026 all jobs from ONE batch), not
  payment-first. One invoice may cover several dispatched jobs of ONE customer †; each job on
  at most one live invoice. Lines = snapshot of the job's current AUTHORISED BR-05 authorisation
  → accepted BR-04 quote revision lines † (Finance cannot edit amounts). Invoice date = today
  (server); due date = date + credit days (customer `credit_days`, default 30, overridable per
  invoice and stored on it). 3 print copies via `GET /invoices/:id/print`.
- GST computed server-side: place of supply = customer `state_code`; same as entity state →
  CGST 9% + SGST 9%, else IGST 18%. Rates + HSN/SAC (default 998732) in `br08_gst_rate_config`
  (default row + optional per-quote-line-type override). Tax per line, half-up to the paisa;
  header = sum of lines. Money in integer paise.
- D6: invoice blocked unless customer AND assembly are both APPROVED (build fn + DB trigger).
  Customer GSTIN + state required † (unregistered customers blocked — see open decisions).
- Issued invoices are immutable: content frozen by trigger; child rows only insertable in the
  creating transaction; status/paid amount move only via allocation/credit-note triggers.
- Payments: **FINANCE** records receipts and allocates (partial supported; cannot exceed
  receipt unallocated or invoice balance). When an invoice reaches PAID, its live jobs move to
  `service_jobs.status='CLOSED'` in the same tx † (+ job_status_history).
- Credit note: **FINANCE** raises + approves in one step. Full cancellation of one invoice;
  reasons `WARRANTY_FAILURE` (failed job must be on the invoice, within 3 months of that job's
  POD date †) or `INVOICE_CORRECTION`. Paid amounts are reversed back to the receipts (customer
  credit); jobs are released from the invoice. BR-09 hook: optional `warranty_return_job_id`
  (must be a BR-02 repeat of the failed job).
- Waiver / no-charge closure: **SALES** only; job must not be on a live invoice; closes the job.

**OPEN DECISIONS (BR-08, flagged, not resolved):**
1. Quote total composition (CLAUDE.md §5) — a quote revision with non-zero revision-level
   `freight_charge` or `inspection_fee_pre_tax` is BLOCKED from invoicing (not silently dropped),
   and so is an authorisation whose amount ≠ quote-lines total (partial acceptance). Needs sign-off.
2. ~~Unregistered (no-GSTIN) customers cannot be invoiced.~~ RESOLVED by migration 028: they get a non-GST CASH BILL (§4k).
3. ~~MATERIAL lines may need a goods HSN~~ DECIDED 31 Dec 2026 (client): repair SAC is ALWAYS 998732 (migration 061, §4zf).
4. Credit notes are full-value only for WARRANTY_FAILURE / INVOICE_CORRECTION. (029 adds the partial, line-based
   SALES_RETURN credit note + customer refunds for BR-12 returns, §4l.) Money reversed by a full credit note
   sits as unallocated customer credit on the receipt — refund / adjustment process undefined.
5. A job closed by full payment stays CLOSED if its invoice is later cancelled by an
   INVOICE_CORRECTION credit note; it can be re-invoiced, but there is no "reopen" status.
6. TDS deducted by customers is not modelled: a short-paid invoice never reaches PAID, so its
   jobs never auto-close. Needs a Finance rule (TDS allocation / write-off).
7. Waiver has no dispatch prerequisite; returning a waived, never-released unit has no DC path
   (ties to BR-07 open decision 3 — STOP has no downstream path).
8. CHN state code seeded as 33 (Tamil Nadu) from the site name — confirm. No GSTIN/bank seeded
   for either company. "NA" in the DC number is copied literally from the client sample.
9. Round-off to the nearest rupee is NOT applied (invoice total is exact to the paisa).

## 4f. BR-09 (after-sales / warranty) — migrations 015/016, src/modules/br09 (+ BR-02 repeat link)

Built + live-tested. **No BR-09 draft SQL package exists** (the "19 proposed tables" the
register mentions were never delivered). Sources: the BR-09 Rev01 client decision register
(30 recorded responses, SOP "CLIENT REVIEW – NOT APPROVED", embedded in
`Brightech_UI_Design_Handoff/.../BR09_Warranty_prototype.html`) + client decisions in the
build session (†). Schema is new.
- Flow: Sales registers a case (`ASC-<CODE>-000001`, continuous per company, 09A-03) with
  the original Job if known; else it sits in the unmatched queue and Purchase matches it once
  (09A-02). Matching snapshots the original job's BR-08 invoice (live, else latest), POD date
  and warranty status. Sales acknowledges / communicates (09A-06, 09C-04); Purchase starts review.
- Repeat return: NEW JIN + Job through the normal BR-02 inward → verify, then
  `POST /jobs/:id/repeat-link` (PURCHASE, new BR-02 endpoint, `br02_link_repeat_job`) writes
  `job_repeat_links` (R01/R02…, original + previous job resolved by the DB; same customer;
  original must have been dispatched; new job created after that dispatch) (09B-01/10).
  BR-09 only attaches that job to the case — it never creates Job IDs, posts stock, invoices,
  or closes jobs.
- Engineer technical assessment on the repeat job (current accepted engineer; outcomes per
  09B-05). Coverage outcomes (WARRANTY_REPAIR / GOODWILL / REPLACEMENT / REFUND_REVIEW) need
  an assessment — dates never approve a claim (09B-06). WARRANTY_REPAIR requires IN_WARRANTY.
- Warranty status = 3 months from the original job's POD date † (same rule as BR-08), advisory.
- REFUND_REVIEW creates a `br09_credit_note_requests` row (REQUESTED); FINANCE fulfils it via
  `br09_fulfil_credit_note_request`, which inserts the **BR-08** credit note (all BR-08
  triggers apply: Finance, 3-month window, invoice cancel, payment reversal) with
  `warranty_return_job_id` = the case's latest repeat job, or declines with a reason †.
- Case closure: PURCHASE (09C-06) with a reason, a Sales RESOLUTION communication after the
  outcome, goodwill approved / CN request resolved, and for repair outcomes every repeat job
  dispatched back (BR-08). No decision needed only if nothing was returned (09A-10). Closing
  a case NEVER touches service_jobs — separate from BR-08 paid-job closure.
- Case SLA clocks (acknowledgement / initial assessment / resolution) use the 012 calendar via
  `br09_sla_targets` — **UNSEEDED** † (P05/P06), so `due_at` is NULL until Brightech sets targets.
- Analytics views: repeat failures, root cause, goodwill, feedback (`GET /support-analytics`).

**CLIENT-UNCONFIRMED authorities (same pattern as DOFA):** `br09_authority_config`
(`CLAIM_DECISION`, `GOODWILL_APPROVAL`) is **unseeded**, so claim decisions and goodwill approvals
are **blocked** until a SYSTEM_ADMIN assigns a role (`PUT /support-config/authorities`). The
register only *suggests* Purchase Executive for claims (09C-02); goodwill authority and limits are
unassigned (09B-08, P02/P03). The code picks no approver. The integrity suite assigns PURCHASE
temporarily and restores the empty config afterwards.

**Migration 020 (12 Nov 2026, gaps found against the official BR-09 Rev01 SQL — that SQL is NOT applied):**
- `br09_case_evidence` (CUSTOMER_PHOTO / CUSTOMER_VIDEO / CUSTOMER_EMAIL / ORIGINAL_INVOICE / DELIVERY_POD / TEST_RECORD),
  linked to the case and optionally a claim decision of the same case; Sales or Purchase; append-only; open cases only
  (ON_HOLD included); `received_at` never in the future. `POST /support-cases/:id/evidence`.
- `REFUND_REPLACEMENT_REVIEW` authority in `br09_authority_config` (**UNSEEDED = blocked, CLIENT-UNCONFIRMED**) +
  `br09_refund_replacement_reviews` (append-only). A REPLACEMENT or REFUND_REVIEW decision needs an APPROVED review:
  the Finance credit-note request is now raised on review APPROVAL (no longer on the decision), closure is blocked
  until approved, and a REJECTED review lets the decision be replaced. `POST /support-cases/:id/refund-replacement-review`.
- Case statuses `ON_HOLD` and `CANCELLED` (Purchase only, reason required). Both only from REGISTERED/UNDER_REVIEW
  (+ ON_HOLD → CANCELLED) and only while NO claim decision and NO credit-note request exists. ON_HOLD resumes only to
  the status it was held from; closing needs resume first. CANCELLED is terminal (all child writes rejected) and
  stops all case SLA clocks. `POST /support-cases/:id/hold|resume|cancel`.

**OPEN DECISIONS (BR-09, flagged, not resolved):**
9. (020) Who may hold/cancel: built as PURCHASE only (Sales may need to cancel a duplicate it registered).
10. (020) Cancellation is also refused once a repeat job (returned unit) is linked — conservative; not in the brief.
11. (020) ON_HOLD does NOT pause case SLA clocks (no pause rule defined; the official SQL also leaves it pending).
12. (020) No maker-checker between the claim decider and the refund/replacement reviewer (same as goodwill);
    the same person can do both if both authorities map to their role.
13. (020) Engineers cannot record evidence (TEST_RECORD comes from Sales/Purchase); evidence is file references only.
14. Still open from the reconciliation: pre-arrival return tracking, goodwill scope/cost, BR-03 report link on the
    assessment, resolution-action / commercial-link records, communication send-status, warranty-terms evidence.
1. Warranty-term conflict: register 09A-07 says "per accepted quotation/invoice, no default
   period" and BPD CFG-76 says a 90-day default; built to the BR-08 client-confirmed 3 months from
   POD. There is no per-quote/invoice warranty field anywhere.
2. Free warranty repair has no customer authority: BR-05 release (needed before BR-06/BR-07
   material issue) requires a customer PO/Job Order/email, so a free repeat repair cannot get
   material through the ledger today. The free repeat job closes via the BR-08 Sales waiver †.
3. REPLACEMENT has no dispatch path: BPD says a free replacement ships on a delivery challan
   (BT/DC series), but BR-08 only dispatches BR-07-released customer units. REPLACEMENT closure
   currently requires only the resolution communication.
4. Refund outside warranty: a credit-note request is always raised as BR-08 `WARRANTY_FAILURE`,
   so BR-08 rejects it after 3 months from POD. Refund of an out-of-warranty unit is undefined.
5. Customer acknowledgement before closure (P09/P14) is not required; only a sent RESOLUTION
   communication is.
6. Return freight responsibility (09B-02, P10), RCA escalation threshold/owner (P13) and
   supplier warranty claims (BPD P-50 RM-11) are not modelled.
7. One current decision per case; it can be replaced only after a goodwill REJECTED or a CN
   request DECLINED. No maker-checker between decider and goodwill approver (not specified).
8. Case number format `ASC-<CODE>-000001` follows the JIN/JOB/MR/QT/PO convention; the client
   has not specified one.

## 4g. BR-10 (management MIS + RBAC) — migration 017, src/modules/br10

Built + live-tested. **No BR-10 SQL draft exists.** Sources: the BR-10 Rev01 prototype
(`Brightech_UI_Design_Handoff/.../BR10_Management_MIS_prototype.html`: 30 client decisions,
role catalogue, 20-row permission proposal, P01–P15, tests T01–T30; all "NOT APPROVED") +
build-session client decisions (†).
- **Read-only contract:** reports are SELECT/GROUP BY run inside `PgService.readOnly()`
  (`BEGIN TRANSACTION READ ONLY`, so Postgres rejects any write). BR-10 writes only `br10_*`
  tables (+ `activity_audit_log` for governance actions). The suite proves source tables'
  counts + md5 checksums are unchanged across every report and export.
- **No second role system:** `employees.role_code` stays the identity. `br10_role_catalogue` maps
  R_* → existing codes; a binding is rejected unless the employee's role_code matches.
- **Entitlement, server-side, at every call** (`Br10AccessService`): active employee → ACTIVE
  `br10_role_bindings` → `br10_permission_matrix` (proposal, verbatim) allows data class + action
  → ACTIVE named-employee `br10_report_grants` row for (report, VIEW|EXPORT, company) → row
  scope (union): COMPANY / CUSTOMERS (Sales, explicit `br10_sales_customer_assignments` †) /
  JOBS (engineer's current assignments, no customer fields) / SELF. Every denial →
  `br10_report_access_log` (append-only) + 403. Revocation applies on the next call.
- **Grants start INACTIVE, never auto-granted, no self-grant.** SYSTEM_ADMIN creates them. The DB
  derives the required approvals: STANDARD (SYSTEM_ADMIN, own company); FINANCIAL for
  MARGIN_PROFIT / RECEIVABLES / AUDIT; CROSS_COMPANY when the target company ≠ the employee's.
  FINANCIAL and CROSS_COMPANY come from the **data-owner company's configured authoriser** †
  (`br10_authority_config`, **UNSEEDED = blocked, CLIENT-UNCONFIRMED**). Independent approvers
  are required, and SYSTEM_ADMIN can never authorise FINANCIAL (T08). VIEW ≠ EXPORT.
- Masking: `br10_column_masks` (EXPORT or ALWAYS) is applied before CSV/XLSX/PDF †; every export
  is logged with actor, company set, row scope, filters, SHA-256 filter checksum, format and rows.
- Reports: SERVICE_PIPELINE, QUALITY_WARRANTY, SLA_MONITOR (OPERATIONS); PROCUREMENT_SUMMARY,
  INVENTORY_POSITION (PROCUREMENT); RECEIVABLES_AGING (RECEIVABLES); RECEIVABLE_STATUS (Sales
  tier, no amounts); JOB_PROFITABILITY (MARGIN_PROFIT: authorised value, invoiced taxable,
  job-linked supplier PO cost, **provisional margin labelled UNVERIFIED** † with the formula
  returned); ENGINEER_PERFORMANCE (SELF); ACCESS_AUDIT (AUDIT). Missing sources return NULL plus
  a readiness reason (SUPPLIER_MASTER_PENDING, DRAFT, PENDING_CONFIG), never a zero. Supplier
  cost / PO value appear ONLY in JOB_PROFITABILITY.
- Cross-company: `?companies=a,b`, each company needs its own ACTIVE grant (R_MGMT_GROUP rows
  only). This is a separate parameter, not `company_id`, so CompanyScopeGuard's own-company rule
  is unchanged for every other module.

**Migration 021 (12 Nov 2026, gap found against the official BR-10 Rev01 SQL — that SQL is NOT applied):**
- Data class `PII_CUSTOMER`. A `PII_CUSTOMER` row in `br10_report_catalogue` is an ENTITLEMENT (not runnable —
  `GET /mis/reports/PII_CUSTOMER` is 400), granted through the normal named-grant flow (INACTIVE → approvals, no
  self-grant). The grantee needs an ACTIVE role-mapped binding (no matrix row is used for PII).
- Mask scope `applies_to='PII'`: `customer_name` / `customer_gstin` are masked **on screen and in exports** unless the
  viewer holds an ACTIVE PII_CUSTOMER grant for that action (VIEW = screen, EXPORT = exports) on EVERY company in the
  request (`br10_pii_unmasked`, checked at every call; revocation is immediate). Report responses carry
  `scope.pii_unmasked`.

**OPEN DECISIONS (BR-10, flagged, not resolved):**
9. (021) Who authorises PII access is CLIENT-UNCONFIRMED: built as STANDARD (SYSTEM_ADMIN of the grantee company)
   + CROSS_COMPANY for another company — not the FINANCIAL authoriser and no dedicated PII authority.
10. (021) Multi-company requests unmask only if PII is granted for every requested company (all-or-nothing).
11. (021) PII set = customer name + GSTIN only; contact details, addresses and email are not in any BR-10 report today.
12. Still open from the reconciliation: role-catalogue/matrix approval layer, grant expiry + justification,
    run/export evidence (hashes, failed runs), data-quality register, column allow-lists (plus §4g item 7).
1. Role naming: R_MGMT_COMPANY and R_MGMT_GROUP both map to MANAGEMENT (the group difference
   is only the cross-company grant). R_AUDITOR has no existing role_code and **cannot be bound**.
   STORES_QUALITY and EXTERNAL_COORD have no R_* code, so they get no BR-10 access.
2. Permission matrix gaps (built verbatim, deny-by-default): R_MGMT_COMPANY has no PROCUREMENT
   row, R_FINANCE_EXEC has no OPERATIONS row, and no role has an inventory-specific class
   (INVENTORY_POSITION is under PROCUREMENT).
3. FINANCIAL_GRANT / CROSS_COMPANY_GRANT authoriser roles (P06/P07) are unassigned. The AUDIT
   class uses the FINANCIAL authoriser.
4. Margin basis (P10): the provisional formula excludes labour, stock issued and freight; it is
   UNVERIFIED.
5. Masking / retention policy (P07/10C-08): only a minimal PII set is masked on export
   (customer name, GSTIN, audit filters); there is no retention rule.
6. Aging buckets (NOT_DUE / 1-30 / 31-60 / 61-90 / 90+) are not client-confirmed.
7. Not built: REVIEW action / review action items (10C-06), KPI alerts and escalation
   recipients (10C-03/04, P11), review cadence (10C-05, P12), KPI validation workflow
   (10C-10, P13; all reports stay `kpi_status=DRAFT`), scheduled historical extracts (10A-08).
8. Supplier-level KPIs and lead time stay null (SUPPLIER_MASTER_PENDING / DRAFT: 10B-02/08).
9. R_MGMT_COMPANY also has no PII_CUSTOMER, ENGINEER_PERFORMANCE or AUDIT row: Management can't be granted the
   Engineer performance / Access audit reports, and customer name / GSTIN stay masked for Management.

**Governance reads (17 Nov 2026, no migration; for the /mg + /a UI).** Tests: `test/flow.e2e-spec.ts` BR-10 block.
- `GET /mis/role-bindings` (SYSTEM_ADMIN): the company's bindings + employee code / name / role / active flag and
  created / activated / revoked-by names. INACTIVE first, then ACTIVE, REVOKED.
- `GET /mis/report-grants` (SYSTEM_ADMIN, existing): now also `employee_name`, `target_company_code`, `data_class`
  (`employee_code` was already returned, now documented).
- `GET /mis/report-grants/pending-my-approval` (any role): INACTIVE grants with `can_approve_kinds` = the approvals the
  CALLER can record now, computed with the same clauses as `br10_guard_approval` (required + not recorded; not the
  grantee; not already approved by the caller; STANDARD = SYSTEM_ADMIN of the grantee company; FINANCIAL / CROSS_COMPANY =
  configured authoriser role of the data-owner company, FINANCIAL never SYSTEM_ADMIN). Rows with no kind are dropped.
- `GET /mis/employees` (SYSTEM_ADMIN): active employees + `bindable_role_codes` (R_* whose maps_to_role_code = their role).
- `GET /mis/companies` (any role): legal entities (id, entity_code, name) for report scope / grant targets.
- Demo data: `npm run seed:demo-mis` (DEMO-ADM / DEMO-MGT / DEMO-FIN, bindings + grants in every state; never sets the
  authoriser config).

## 4h. BR-11 (Sales & Supply: enquiry → quote → SO → reserve → outward → POD → billing → closure) — migrations 018/019, src/modules/br11

Built + live-tested. Source: BR-11 Rev01 package (10 Nov 2026, CLIENT REVIEW / NOT APPROVED: 29
accepted recommendations + 11B-02 "Suggest"; `~/Downloads/BR11_Rev01_Complete_Package.zip`). **The
package's SQL was NOT applied**: it targets doc schemas (`br08_invoice_drafts`, `br08_invoice_accounting_posts`,
`br06_supplier_po_lines`, a `purchase_purpose` CHECK) that do not exist here. 018 is reconciled against the
live schema (header of 018 has the mapping table). 019 = Prisma relation fix (same pattern as 004/010).
- **Ownership:** BR-11 owns only sale orders + fulfilment records. Stock = fdn_* ledger via InventoryService;
  supplier PO = BR-06; invoice/receipt/credit note = BR-08; audit = `activity_audit_log`. No BR-11 counter,
  ledger, billing-handoff or procurement-link table (the doc's `br11_billing_handoffs` /
  `br11_sales_procurement_links` / `br11_company_document_counters` / `br11_audit_events` were dropped as
  duplicates). BR-11 never writes `service_jobs` (11C-01); a sold unit back for repair = new BR-02 JIN/Job.
- **Numbering:** shared `company_number_counters` (number_kind widened to varchar(6)): `SE-`, `SQ-`, `SO-`,
  `SOUT-<CODE>-000001`, continuous, no FY reset (11A-08, 11C-05). SO number assigned at verification.
- **Roles:** SALES = enquiry, quote send + customer responses, draft SO + authorisation evidence, change
  requests. PURCHASE = priced quote revisions (create/issue), SO verification (11B-01), order payment terms,
  reservations, sourcing + SALES_ORDER PO, outward/pick/dispatch/POD, change-request decisions, closure.
  FINANCE = advance confirmation against a BR-08 receipt, product invoices. SYSTEM_ADMIN = policy config.
  All checked by RolesGuard AND by `br08_has_role` in the DB triggers.
- **Products** = `fdn_item_master` items (APPROVED/ACTIVE at quote issue + invoice), never `assemblies`
  (customer equipment, 11A-04). Prices are integer paise pre-tax, typed by Purchase; SO lines snapshot the
  issued quote line (Sales cannot send a price). Issued revisions + lines and verified SO lines are immutable.
- **Reservation (11B-04/05):** request → `fdn_reserve` (ref `BR11_SALES_RESERVATION`) → CONFIRMED; the DB
  verifies CONFIRMED against the real ledger row. Idempotent on the client `Idempotency-Key`. Outward ships
  ONE whole reservation per line (ledger can't partially decrement — same as BR-07). Dispatch posts
  `fdn_post_movement` ISSUE MAIN_STORE → (no destination) ref `BR11_SALE_ISSUE`, then consumes the reservation.
  Dispatch needs pick verification + a packing PHOTO per line (11C-02), pre-checked before any ledger post.
- **Statuses are derived:** POD evidence → line/order PART_DELIVERED/DELIVERED; approved CANCELLATION → CANCELLED;
  closure review → CLOSED. Direct status updates are rejected by trigger.
- **BR-06 SALES_ORDER:** `br06_supplier_purchase_orders.purchase_purpose` ADDED (default CUSTOMER_JOB; the
  column/constraint did not exist) + `br06_po_purpose_source_check`; repair columns relaxed to purpose-conditional.
  `br06_sales_sourcing_authorisations` (one exact SO line, offer + comparison evidence, rank; rank>1 needs MD
  evidence like BR-04). PO lines = offer XOR sourcing authorisation (`br06_po_line_source_check`). Same PO series,
  release, GRN and ledger receipt. Repair PO path unchanged.
- **BR-08 PRODUCT_SALES:** `br08_invoices.invoice_type` ADDED (REPAIR default). `br08_sales_invoice_sources` +
  `br08_invoice_sales_lines`; `br08_issue_sales_invoice` inserts into the SAME `br08_invoices` (Finance-only,
  INV series, immutability, GST maths, receipts, allocations, INVOICE_CORRECTION credit note). Repair job/lines
  cannot attach to a product invoice. Issue is idempotent on `Idempotency-Key`. `br08_check_invoice_totals`
  replaced with a type branch (REPAIR branch unchanged).
- **Closure (11C-09):** Purchase; DB computes every flag: all live lines POD-delivered = invoiced = accepted,
  ≥1 live invoice, and all invoices PAID if policy requires.

**CLIENT-UNCONFIRMED (hook built, unconfigured = BLOCKED, never defaulted):**
- 11C-07 invoice trigger — `br11_company_policies.invoice_trigger` (ADVANCE / DISPATCH / DELIVERY; MILESTONE has
  no schedule model and stays blocked). Unset ⇒ product invoicing blocked.
- 11C-09 payment before closure — `requires_full_payment_for_closure`. Unset ⇒ closure blocked.
- P-12 product GST — `br08_gst_rate_config` row `quote_line_type='PRODUCT_SALE'` (unseeded; NO fallback to the
  repair SAC 998732). HSN = item `hsn_tax` if valid, else the config HSN. One rate for all products.
- 11B-02 advance — NO blanket advance. Per-order `br11_order_payment_conditions` (NOT_REQUIRED / FIXED_AMOUNT /
  PERCENTAGE / FULL + evidence). No terms ⇒ reservation and sourcing blocked; required advance ⇒ Finance must link
  a BR-08 receipt covering `required_amount_paise` (Purchase enters it from the terms; no % basis is computed).
- 11A-05 discount/margin bands — not enforced; BR-04's 10% rule NOT applied. `list_unit_price_paise` is display only.
The integrity suite sets these temporarily and restores them afterwards.

**OPEN DECISIONS (BR-11, flagged, not resolved):**
1. Outward / pick / packing / POD / tracking built as PURCHASE (mirrors BR-08 dispatch); Stores may need them.
   Reservation requests also PURCHASE only.
2. No saleable flag on `fdn_item_master` (only `fdn_assembly_master.saleable`, which the ledger can't stock):
   any APPROVED/ACTIVE item can be sold.
3. Supplier master: `supplier_id` (fdn_suppliers) optional, supplier name snapshot required — no supplier
   approval flow exists (same as repair PO). MD approver for non-L1 is any employee (role not validated, like BR-04).
4. GRN for a SALES_ORDER PO goes to general MAIN_STORE stock; it is not auto-reserved for that order.
5. Change requests: only APPROVED CANCELLATION changes data, and only if nothing is shipped, invoiced, reserved or on
   a live supplier PO (P-05 thresholds/refunds pending). PRICE/QTY/SUBSTITUTION/etc. are recorded decisions only —
   a new quote revision + order is required. No maker-checker between requester and decider.
6. Short delivery (POD qty < shipped) and FAILED/DAMAGED records have no follow-up path; such a line never reaches
   DELIVERED, so the order cannot close. Commercial sales returns / product warranty credit are undefined
   (11C-10, P-13): WARRANTY_FAILURE credit notes stay repair-only; product invoices use INVOICE_CORRECTION.
7. Closure "reconciled" interpreted as delivered = invoiced = accepted on every live line.
8. A SO must use the latest ISSUED, unexpired revision (checked at creation and verification). One SO per invoice.
9. Advance receipt reuse: a BR-08 receipt can back several orders' advances only up to its amount. Recorded terms are
   immutable (no amendment path).
10. Intercompany transfers (11B-07, P-14), reminder cadence (11C-08, P-06), BR-10 sales MIS report: not built.
11. Number formats `SE/SQ/SO/SOUT-<CODE>-000001` follow the house convention; the doc proposed 7 digits.

**Sales & Supply desk reads (17 Nov 2026, no migration):** `src/modules/purchase-desk/sales-supply-desk.*`. Tests:
`test/br11.e2e-spec.ts` (assertions at each flow stage + a guard test). Additive: `GET /sales-enquiries` / `GET /sales-orders`
(raw rows) are unchanged. Roles SALES / PURCHASE / FINANCE / MANAGEMENT; company from the token; purchase-desk
conventions (`page`, `page_size` <= 100, csv filter, `search`, unknown params 400, `counts_by_*` under `search` only).
Never joins sourcing authorisations / supplier offers / SALES_ORDER PO prices. Money = paise bigint strings.
- `GET /sales-supply/enquiries`: + customer name / code, sales owner name, line / quote counts, latest quote. Filter `status`.
- `GET /sales-supply/quotes`: one row per SQ quotation, LATEST revision: status, validity, line count, `total_paise` (sum of
  line_total_paise), released / last sent (+ channel) / latest response, revisions + SO counts, `last_activity_at`.
  `stage` (derived, not stored, filter + counts): DRAFT -> TO_PRICE; CANCELLED -> CANCELLED; ISSUED + newest response
  ACCEPTED / PART_ACCEPTED / REJECTED -> same; any other response (ENQUIRY / NEGOTIATING / NO_RESPONSE) or a dispatch event ->
  WITH_CUSTOMER; else ISSUED. Ordered by last activity desc.
- `GET /sales-supply/orders`: + customer, quote no. / revision, `order_total_paise` (sum round(accepted_qty x unit price)),
  line pipeline counts from `br11_v_sales_order_lines` (`lines_reserved` = reserved + shipped >= accepted, `lines_shipped`,
  `lines_delivered` = outstanding <= 0, `lines_invoiced`), pending authorisations, payment terms recorded / advance kind /
  `advance_cleared` (NOT_REQUIRED or Finance-confirmed), open change requests, live outward count.
- `GET /sales-supply/outwards`: + customer, line counts (picked = past DRAFT, with packing evidence, DELIVERED), latest
  tracking note, the Sales Orders on it. Search includes SO number and tracking reference.
- (18 Nov 2026, for the Finance screens) `GET /sales-supply/orders` also returns the advance amount / percent, terms recorded
  at / by name and advance confirmed at, and takes `advance_pending` (true = terms need an advance Finance hasn't confirmed).
- `GET /sales-supply/invoice-queue` (FINANCE / MANAGEMENT): VERIFIED / PART_DELIVERED / DELIVERED orders with un-invoiced
  value. `readiness` mirrors `br08_build_sales_invoice`: BLOCKED (trigger unset / MILESTONE, no active PRODUCT_SALE GST rate,
  company invoicing profile incomplete, customer not APPROVED, customer GSTIN / state missing; `blocked_reason` uses the
  server wording) > READY (some line has `br11_line_invoiceable_qty - br11_line_invoiced_qty > 0`) > WAITING. Returns
  tax regime (customer vs company state), invoiceable / un-invoiced taxable paise, the newest trigger event (advance
  confirmed / SOUT dispatched / POD delivered) and `config` {invoice_trigger, product_gst_rate_configured, blocked}.
  Item-level refusals (item not APPROVED / ACTIVE, or no valid item HSN `^[0-9]{4,8}$` while the PRODUCT_SALE rate row has no
  HSN) on the lines a full preview would invoice now are BLOCKED too (6 Dec 2026), so the queue never says READY for an order
  the preview refuses.
- `GET /payments` (FINANCE / MANAGEMENT, BR-08 module; was POST-only): receipts with customer name, unallocated amount,
  `advance_backed_paise` (BR-11 advances confirmed against it) and `available_for_advance_paise` (same arithmetic as
  `br11_guard_payment_condition`). `customer_id`, `search`, paging. Receipts have no receipt number (none exists in BR-08).
  Response schemas are `PaymentReceiptListRow` / `PaymentReceiptListPage` (renamed: `ReceiptListRow` / `ReceiptListPage`
  are the BR-02 JIN register schemas; the same class name would overwrite them in the OpenAPI document).

## 4i. Frontend lookups + uploads — migrations 022/023, src/modules/uploads (+ BR-02/BR-03/Masters reads)

Additive read endpoints for gaps found building the Engineer UI (12 Nov 2026). No existing table changed;
existing routes behave as before (two gained optional data: `search` param, `reviews[]` field). Tests:
`test/lookups.e2e-spec.ts`.
- G1 `GET /my-jobs?status=` (ENGINEER): jobs whose CURRENT assignment is the caller (incl. PENDING custody), with
  JIN, unit n of m, serial/make/model and the `assemblies` name. CRITICAL→URGENT→NORMAL, newest first, max 500.
- G4 `POST /uploads` (multipart, field `file`, any role) → `file_uri = /api/uploads/<id>`; `GET /uploads/:id` streams
  bytes to the same company only. Types: jpeg/png/webp/heic/heif/mp4/mov/pdf; declared type must match the bytes
  (no SVG/HTML). `file_uploads` (022) is append-only + uploader-in-company trigger; bytes on disk under `UPLOAD_DIR`
  (default `./storage/uploads`, git-ignored), `UPLOAD_MAX_BYTES` default 25 MB. Existing media endpoints still accept
  ANY `file_uri` — they do not require an upload row.
- G9 `GET /inspection-reports/:id/media`. Repair / custody photos: `job_photos` + `GET /jobs/:id/photos` (046, §4q).
- G10 `GET /material-requests/:id/catalogue?search=&limit=`: bridge rows the line trigger accepts (APPROVED + active)
  with `item_bridge_id` + the Item Master row.
- G13 `GET /jobs/:id/inspection-report` now also returns `reviews[]` (Purchase ACCEPT/RETURN + comment).
- G5 `GET /masters/items?search=` (optional; without it the query is unchanged).

**OPEN DECISIONS (lookups, flagged, not resolved):**
1. ~~Bridge has no writer~~ — addressed by migration 023 (below), with CLIENT-UNCONFIRMED rules.
2. ~~Uploaded files live on the API host's disk~~ bytes are in Postgres since 046 (§4q); still no retention / virus-scan policy, no object storage.
3. Media endpoints don't verify that `file_uri` points at a `file_uploads` row of the same company (would change
   existing behaviour).

**Migration 023 — Item Master → catalogue bridge sync (12 Nov 2026):**
- `trg_br03_sync_item_bridge` (AFTER INSERT / UPDATE OF status, standard_name, base_uom on `fdn_item_master`) upserts
  the item's `br03_item_catalog_bridge` row (code, name, UOM, status). The trigger is the ONLY writer of the bridge;
  never insert bridge rows by hand (test fixtures read the synced row via `bridge()` in `test/helpers.ts`).
- Existing items were backfilled. The bridge now has the FK `br03_item_catalog_bridge_item_fk → fdn_item_master(id)`.
- Bridge rows are never deleted (many tables reference them); a de-listed item's row becomes `INACTIVE`.
- Changing an item's `base_uom` updates the bridge UOM, so an existing material line with the old `uom_snapshot`
  can no longer be edited (the line trigger compares them). Changing UOM on a live item is a BR-01B governance question.

**CLIENT-UNCONFIRMED (built with developer defaults; Brightech must confirm — same pattern as DOFA/authorities):**
1. **Status mapping** (mirrors the ledger's APPROVED/ACTIVE rule, `br03_bridge_status_for()`): Item Master
   APPROVED/ACTIVE → bridge APPROVED (requestable); DRAFT/UNDER_REVIEW → PENDING_APPROVAL (not yet);
   ON_HOLD/INACTIVE/SUPERSEDED → INACTIVE + `is_active=false` (not requestable). Bridge REJECTED is never produced.
2. **Whole-number quantities only:** synced rows get `allows_fraction=false`, `qty_precision=0`. Item Master has no
   fraction/precision field; adding one needs **BR-01B owner sign-off** (then a migration + sync change). The sync
   never overwrites these two columns on an existing row.
3. **No "request a new item" workflow:** an uncatalogued part is handled outside the system — the engineer asks
   Purchase, Purchase creates + approves it in the Item Master, and it syncs. The UI shows an empty-catalogue note
   ("Part not listed? Ask Purchase to add it to the Item Master.").

**Purchase desk reads — migration 024, src/modules/purchase-desk (13 Nov 2026):** additive read endpoints for the
Purchase UI (G14–G22, B-1..B-3, C1-1, C2-1/2). Tests: `test/purchase-reads.e2e-spec.ts`. 024 only adds 3 indexes on
`activity_audit_log` (it had none; the overview and job last-activity read it). All company-scoped from the token.
- Every list/lookup is paginated: `?page=1&page_size=25` (max 100) + `search` → `{ rows, total, page, page_size }`.
  Enum filters take comma-separated DB values (`status=REGISTERED,VERIFYING`). Unknown params are 400.
- `GET /inward-receipts` (PURCHASE, MANAGEMENT): status, priority, `month=YYYY-MM` (receipt_at, company tz), search
  (JIN, customer, DC no.). Rows add customer_name/code, groups_count, units_received (Σ group qty), units_total, units_verified.
- `GET /jobs` (PURCHASE, MANAGEMENT): status, priority, `engineer_id=<uuid>|unassigned`, search (job, JIN, serial,
  make, model, assembly, customer). Rows add JIN, unit n of m, equipment, customer, current engineer id/name, response,
  `last_activity_at` = latest of job/assignment timestamps and audit rows whose entity_id or top-level after_state.job_id is the job.
- `GET /rfqs` (PURCHASE only, like `/rfqs/:id`): status, job_id, search; job_id/job_number + lines/invites/offers counts, no prices.
  `GET /rfqs/:id` gained `job_id`, `job_number`, `sources[]` (shortage → stock-check line → stock check → MR) and
  `item_code`/`item_name` on lines.
- `GET /quotes` (PURCHASE, MANAGEMENT): status (matched on the LATEST revision), job_id, search; latest revision status +
  revised_pre_tax/tax/freight. No reference/procurement offer ids.
- `GET /lookups/customers` (PURCHASE, SALES; default status PENDING_APPROVAL,APPROVED; no contact/GST fields),
  `/lookups/engineers` (PURCHASE; active ENGINEERs + open_jobs/pending_custody), `/lookups/employees?role=` (PURCHASE;
  active), `/lookups/assemblies` (PURCHASE; the shared `assemblies` table, not fdn_assembly_master),
  `/lookups/custody-locations` (PURCHASE; active), `/lookups/item-bridge` (PURCHASE; ids or search required). All take `ids=`.
- `GET /equipment-units/:id/photos` (any role in the company, like the receipt detail). `GET /inward-receipts/:id` units
  gained `job_id`/`job_number` (null before verification).
- `PATCH /equipment-units/:id` (PURCHASE): serial_number, observed_make/model, reported_fault, physical_condition,
  accessories; only while verification_status is PENDING/ON_HOLD; audit `BR02_UNIT_DETAILS_UPDATED` (changed fields only).
- `GET /jobs/:id/progress` (PURCHASE, MANAGEMENT): 10 derived stages (ASSIGNED, CUSTODY, INSPECTION, REPORT_REVIEW, MATERIAL,
  QUOTE, AUTHORISATION, PO_GRN, REPAIR_TEST, DISPATCH_INVOICE), each with status done/current/pending/blocked, `at`,
  `source` and its exact `rule` (also in job-progress.service.ts), plus every job_assignments row with names.
  Current = first not-done stage after the last done one; blocked = that stage while the job is ON_HOLD/CANCELLED, or
  REPAIR_TEST after a BR-07 STOP. QUOTE "sent" comes from the BR04_QUOTE_SENT audit row (revisions have no sent_at).
- `GET /overview/purchase` (PURCHASE, MANAGEMENT; read-only tx; "today"/week in the active calendar's timezone, default
  Asia/Kolkata): verify_units {awaiting = PENDING units, receipts_with_pending_units, verified_today}; assign_engineers
  {unassigned = open jobs with no current assignment, assigned_today = assignment rows incl. reassignments};
  review_reports {awaiting_review = SUBMITTED, returned = RETURNED, reviewed_today = ACCEPT/RETURN reviews};
  jobs_by_status (open statuses, zeros included); engineer_workload (active engineers, max 50) + engineers_total;
  intake_this_week Mon–Sat {units_received = Σ group qty of JINs received that day, units_verified}; latest_activity
  (10 audit rows, actor name, no before/after state). Raw counts only — no targets/denominators.
- OpenAPI name collisions fixed (schemas are keyed by class name; runtime unchanged): BR-04 `QuoteLineDto` →
  `RepairQuoteLineDto`, BR-05 `QuoteResponseDto` → `RepairQuoteResponseDto`, inventory `ReserveDto` →
  `InventoryReserveDto`, BR-09 `AuthorityStatus` → `SupportAuthorityStatus` (BR-10/11 keep the old names).

**OPEN DECISIONS (Purchase desk reads, flagged, not resolved):**
1. Unit details editable only before verification (PENDING/ON_HOLD); after a Job ID exists there is no correction path.
2. List roles kept no wider than the matching detail reads: register/jobs/quotes = PURCHASE + MANAGEMENT, RFQs = PURCHASE.
   Sales has no access to `GET /quotes` (its own worklist is `GET /sales/quotes`, below); job progress excludes ENGINEER/SALES.
3. `inward_receipts.receipt_status` is never advanced by any API (always REGISTERED); the register shows it as stored.
4. Job progress has no "skipped" state: a stage with no record (e.g. no supplier PO because stock covered it, or
   no material for NO_FAULT_FOUND) shows `pending`. PO_GRN done needs every non-cancelled job PO to have a GRN.
5. Overview intake week is fixed Mon–Sat (client calendar); Sunday receipts are not shown.
6. Not built: G23 notifications, G24 global search, RFQ history/cancel/COMPARED (C2-3..5).

**Job-tab gaps — migration 025 (data only) + reads (14 Nov 2026):** found smoke-testing the Purchase job tabs. Tests in
`test/flow.e2e-spec.ts` (BR-05 / BR-06 / BR-07 sections).
- `GET /jobs/:id/material-requests` (PURCHASE, MANAGEMENT): the job's MRs newest first with lines + change requests.
  Lines add `item_code`/`item_name` and `fulfilment` {allocatable_now = ledger `fdn_allocatable(company, item)` (the
  BR-04/BR-05 read, company-wide), reserved_quantity = Σ COMMITTED BR-05 reservations of the line's recheck lines,
  issued / consumed / returned_quantity = Σ BR-07 issues made from those reservations}. Read time only; nothing stored.
  Replaces the inbox filter + per-MR fetch the UI used. `GET /material-requests` is unchanged.
- `GET /jobs/:id/quote-responses` and `/jobs/:id/order-allocations` rows add `source_br04_quote_revision_id`
  (= br05_quote_revision_refs.source_br04_quote_id), `quote_id`, `quote_number`, `revision_no` (0-based, as stored).
  The existing `quote_revision_id` / `accepted_quote_revision_id` are BR-05 ref ids, NOT BR-04 revision ids.
- `GET /quotes/:id` revisions add `assigned_sales_id`, `released_to_sales_by_id`, `released_to_sales_at` from
  `br04_quote_sales_handoffs` (null until that revision is released). Names via `/lookups/employees`.
- **PO → RECEIVED (rule CONFIRMED by the product owner 14 Nov 2026, "all qty posted"):** `POST /grn-lines/:id/post`
  moves an ACKNOWLEDGED / SHIPPED PO to RECEIVED once EVERY PO line has posted GRN quantity (accepted + rejected +
  held, all GRNs) >= ordered quantity; same transaction as the disposition, PO row locked, audit `BR06_PO_RECEIVED`.
  Partial receipts leave the status unchanged. A RECEIVED PO takes no further GRN (createGrn already required
  ACKNOWLEDGED/SHIPPED). `CLOSED` is still never set (no rule). Migration 025 applies the rule once to POs that were
  already fully posted (audit `BR06_PO_RECEIVED_BACKFILL`, actor NULL); idempotent, no schema change.

**Sales desk reads (16 Nov 2026, no migration):** `src/modules/purchase-desk/sales-quotes.*`. Tests:
`test/sales-quotes.e2e-spec.ts`.
- `GET /sales/quotes` (SALES only): quotes of the token's company whose LATEST revision has a `br04_quote_sales_handoffs`
  row with `assigned_sales_id` = caller (latest status RELEASED_TO_SALES/SENT/ACCEPTED/REJECTED/EXPIRED). A quote Purchase
  re-revised to DRAFT drops out until released again. Purchase-desk conventions (`page`/`page_size` <= 100, unknown params 400)
  + `stage` (comma-separated), `valid_until_before=YYYY-MM-DD` (strict `<`; null valid_until excluded), `search` (quote no.,
  job no., customer name/code, serial, make, model). Response adds `counts_by_stage` (all 6 stages; scope + `search` only,
  ignores `stage`/`valid_until_before`). Order: TO_SEND first by `released_to_sales_at` asc, then GREATEST(`sent_at`,
  latest `responded_at`) desc, then `quote_number`. Rows: quote/job/customer/equipment (`assembly_name` from `assemblies`),
  latest revision id/no/status/`valid_until` (YYYY-MM-DD)/`revised_pre_tax`/`tax_total`/`freight_charge`, handoff (+ releaser
  name), sent fields, `latest_response` {response_id, response_type, response_channel, customer_contact, responded_at,
  recorded_by_id, recorded_by_name} = newest `br05_customer_response_events` row whose ref's `source_br04_quote_id` is the
  latest revision. Never offer/estimate/cost ids or supplier prices.
- `sales_stage` (derived, not stored): BR-04 `RELEASED_TO_SALES` -> TO_SEND; `SENT` + no response or latest `AWAITING_RESPONSE`
  -> AWAITING; `SENT` + latest `ACCEPTED`/`REJECTED`/`EXPIRED` -> same name; `SENT` + latest `COUNTER_OFFER`/`TECHNICAL_QUERY`/
  `PARTIAL_ACCEPTANCE`/`ON_HOLD` (anything else) -> IN_DISCUSSION. BR-04 `ACCEPTED`/`REJECTED`/`EXPIRED` -> same name (BR-04
  wins over responses) -- defensive only: no API sets them and `brcm_guard_quote_revision` refuses any UPDATE of a SENT revision.
  DRAFT / SUPERSEDED latest revisions are out of scope.
- `GET /quotes/:id` revisions add `sent_at`, `sent_by_id`, `sent_by_name` from the `BR04_QUOTE_SENT` `activity_audit_log` row
  (entity_table `br04_customer_quote_revisions`, entity_id = revision id, written by sendQuote); null until sent.

**Stores desk reads (16 Nov 2026, no migration):** `src/modules/purchase-desk/stores-desk.*`. Tests: `test/flow.e2e-spec.ts`
(BR-06 block, "Stores desk:" cases). Why: STORES_QUALITY could create / photo / post GRNs but every PO read (list, detail,
lines) and the GRN list were PURCHASE-only, so Stores could not find a PO or its `po_line_id`s.
All `@Roles(STORES_QUALITY)`, company from the token, quantities only (never `unit_price`, `currency_code`, `payment_terms`).
- `GET /stores/receivable-pos`: POs with `po_status` RELEASED / ACKNOWLEDGED / SHIPPED + `acknowledgement` {supplier_reference,
  expected_delivery_date, acknowledged_at} + `latest_shipment` (newest `br06_shipments` row) + `lines_total`,
  `lines_outstanding` (received over all GRNs < ordered), `open_grns`, `can_receive` (= ACKNOWLEDGED / SHIPPED, what
  createGrn accepts). `status` (csv), `search` (PO no., supplier, job no., sales order no.), paging, `counts_by_status`
  (search only). Order: SHIPPED, ACKNOWLEDGED, RELEASED, then expected date asc (shipment, else ack), then po_number.
- `GET /stores/purchase-orders/:id`: same header + lines {po_line_id, line_no, item_bridge_id, item_code, item_name, uom,
  ordered / received (all GRNs) / posted (accepted + rejected + held on posted lines) / outstanding (ordered - received,
  floor 0)} + the PO's GRNs (header rows). 404 / 403 other company.
- `GET /stores/grns`: GRN register with PO no., supplier, job / sales order no., received_by_name, `lines_total`,
  `lines_posted`, derived `grn_status` OPEN (none posted) / PARTIAL / POSTED (all). `status` (csv), `search` (GRN no., PO no.,
  supplier, job no., sales order no.), paging, `counts_by_status`. Newest received first.
- `GET /stores/grns/:id`: register row + lines {item code/name, line_no, all quantities, posted_at, `posted_by_id/name` (actor
  of the `BR06_GRN_LINE_DISPOSED` audit row), movement refs, `media` (br06_grn_line_media, oldest first), `movements`
  (fdn_inventory_journal rows with reference_id = the line, with from/to location role + code)}.
- Demo data: `npm run seed:demo-stores` (DEMO-STO login + demo-purchase jobs driven to an ACKNOWLEDGED and a SHIPPED PO;
  consumes demo jobs, so add a batch first with `seed:demo-purchase -- --again`).

**OPEN DECISIONS (Stores desk, flagged, not resolved):**
1. GRN header has no delivery-note / vehicle fields and `received_at` is always now(); the UI saves DN + vehicle/AWB into `notes`.
2. Post has no hold / reject reason field. 3. No over-receipt rule: createGrn doesn't cap received_quantity at the PO line's
outstanding qty (the UI caps it). 4. A post may allocate less than received; the remainder is never stocked (UI warns).
5. OpenAPI documents `GrnLineInputDto.received_quantity` minimum 1 but the DTO validates `@IsPositive()`.

**Stores stock reads (30 Nov 2026, no migration):** `src/modules/purchase-desk/stores-stock.*`. Tests: `test/flow.e2e-spec.ts`
(BR-06 block "Stores quarantine (SQ0)" / "Stores inventory (SI0)" + the "Stores quarantine: Purchase supplier return" block before
BR-08). For the Stores Quarantine + Inventory pills. **STORES_QUALITY only**, read-only, quantities only. `/stock/*` stays
PURCHASE + MANAGEMENT (not opened to Stores).
- `GET /stores/quarantine`: one row per posted GRN line and hold type (HELD = `held_quantity`, REJECTED = `rejected_quantity`, qty > 0)
  + item (Item Master id via the bridge), GRN / PO line no., PO, supplier, job / SO no., posted-by (disposition audit row),
  `status` IN_QUARANTINE / RETURNED_TO_SUPPLIER (returned >= held + rejected; the BR-06 supplier return sends the whole remainder),
  `returned_at` (first SUPPLIER_RETURN journal row), derived `next_step` (HELD -> PURCHASE_DECIDES, REJECTED ->
  SUPPLIER_RETURN_BY_PURCHASE, returned -> RETURNED) and `reason` = null. Filters `status`, `hold_type`, `search` (item code / name,
  GRN, PO, supplier); `counts_by_status` (search only). `ledger_mismatches` (max 50): items whose QUARANTINE ledger balance differs
  from held + rejected - returned on posted GRN lines (e.g. stock put into quarantine with no GRN).
- `GET /stores/inventory/items` (APPROVED / ACTIVE Item Master rows for the picker; `ids=` resolves any status; `search`) and
  `GET /stores/inventory/items/:id` (item + `fdn_allocatable`, ACTIVE reservations, every location balance of the company).

**OPEN DECISIONS (Stores stock reads, flagged, not resolved):**
1. No hold / reject reason is captured at GRN post (Stores desk decision 2), so `reason` is always null.
2. Supplier return stays PURCHASE only (client-confirmed); there is no "accept held stock" path (QUARANTINE -> MAIN has no writer),
   so a HELD line can only leave quarantine by a supplier return today.
3. `returned_quantity` is pooled per GRN line (not split by HELD / REJECTED): both rows flip to RETURNED together.

**Purchase MR inbox (19 Nov 2026, no migration):** `src/modules/purchase-desk/material-requests-desk.*`. Tests:
`test/purchase-mr-inbox.e2e-spec.ts`. `GET /purchase/material-requests` (PURCHASE, MANAGEMENT; company from the token) for the
"Requests" pill. Additive: `GET /material-requests` (raw rows) is unchanged; the detail panel uses `GET /jobs/:id/material-requests`.
- Purchase-desk conventions (`page`, `page_size` <= 100, unknown params 400). Filters: `status` / `priority` (csv DB values),
  `job_id`, `engineer_id` (= responsible_engineer_id), `search` (request no., job no., engineer name, customer name).
  `counts_by_status` = all 7 statuses (zeros included) over company + `search` only (ignores status / priority / job / engineer).
- Rows: header fields, `purchase_started_by_name`, `engineer_can_edit` (= `br03_can_engineer_edit(id)` at read time), job no.,
  customer name (job -> inward receipt), responsible engineer id/name, `lines_count`, `pending_change_requests`,
  `latest_change_request_at`. No lines, no BR-04 offer / estimate / price, no supplier data.
- Order: CHANGE_REQUESTED, then SUBMITTED, then the rest; then CRITICAL -> URGENT -> NORMAL; then COALESCE(submitted_at,
  created_at) desc; request_number desc.

**OPEN DECISIONS (Purchase MR inbox, flagged, not resolved):**
1. DRAFT requests (not yet sent by the engineer) are included in rows and counts; the UI has no DRAFT tab.
2. `br03_material_change_requests` has no timestamp column: `latest_change_request_at` = changed_at of the
   `BR03_CHANGE_REQUEST_CREATED` audit row (null if a CR was ever inserted without one).
3. RETURNED / WITHDRAWN / CLOSED have no API that sets them (the tests set them by fixture UPDATE). Accepting a change
   request still does not apply the proposed line change.

**Purchase PO register (23 Nov 2026, no migration):** `src/modules/purchase-desk/purchase-orders-desk.*` + additive fields on
BR-06 `GET /purchase-orders/:id`. Tests: `test/flow.e2e-spec.ts` (BR-06 block, "PO register:" / "PO detail:") and
`test/br11.e2e-spec.ts` (SALES_ORDER PO + shipment). For the Purchase "Orders" pill.
- `GET /purchase-orders` (**PURCHASE only**, product owner 23 Nov 2026: Management does not get the PO list yet). Purchase-desk
  conventions (`page`, `page_size` <= 100, unknown params 400). Filters: `status` / `purpose` (csv), `job_id`, `sales_order_id`,
  `supplier_id`, `search` (PO no., supplier, job no., SO no., ack supplier_reference, any shipment AWB/LR). `counts_by_status` =
  all 7 statuses over company + `search` only. Newest created first.
- Rows: header, supplier, job / SO number, customer (job's inward receipt, else the SO's), currency, payment terms, `lines_count`,
  `value_pre_tax` = Σ round(qty × unit_price, 2) as a rupee decimal string (NOT paise; no discount / freight / tax exists on a
  PO), created / released by names, acknowledgement, newest shipment, `expected_date` (shipment expected arrival, else ack
  expected delivery), `grns_count`, `last_received_at`, `lines_outstanding` (same rule as the Stores desk). Never offer ids /
  versions / ranks / landed cost, sourcing-authorisation evidence, customer quote or BR-11 sell prices.
- `GET /purchase-orders/:id` (PURCHASE, unchanged role) now also returns `job_number`, `sales_order_number`, `customer_name`,
  `created_by_name`, `released_by_name`, `acknowledgement` (+ recorded_by), `shipments[]` (newest first), `grns[]` (summary:
  lines total / posted, received + posted accepted / rejected / held qty) and per line `item_code`, `item_name`,
  `product_condition` / `offered_make` / `offered_part_number` (from the source BR-04 offer line; null on SALES_ORDER lines),
  `received_quantity`, `outstanding_quantity`. Response schema `PurchaseOrderReadDetail`; `POST /jobs/:id/purchase-orders` still
  returns `PurchaseOrderDetail`.

**OPEN DECISIONS (Purchase PO register, flagged, not resolved):**
1. Offer discount / freight / landed cost are NOT returned for PO lines (offer-quantity values, not PO values); the Figma
   Disc. / Freight / Landed columns and its freight-inclusive PO value have no PO-level source.
2. No cancel endpoint (no cancelled_at / reason) and no CLOSED rule (no closed_at): those statuses are never reached.
3. "Acknowledged on" / "Shipped on" are server-stamped (now()), not inputs.

**Management PO view (28 Nov 2026, no migration):** `src/modules/purchase-desk/management-po.controller.ts` +
`dto/management-po.dto.ts`. Test: `test/flow.e2e-spec.ts` (BR-06 block, "Management PO view"). For the M-D "Purchase orders" pill.
- `GET /management/purchase-orders` and `GET /management/purchase-orders/:id`, **MANAGEMENT only**, company from the token. Product
  owner 28 Nov 2026: Management monitors POs but **does not see supplier cost**. Same paging / filters / counts as
  `GET /purchase-orders`; rows drop `value_pre_tax` and `currency_code`. Detail = header + names, ack, shipments, GRN summaries and
  lines with item code / name, offered make / part / condition, quantity, uom, received / outstanding only (no `unit_price`, no
  offer / sourcing-authorisation ids). Both are whitelists built over the Purchase reads, so new Purchase columns never leak.
- `GET /purchase-orders(/:id)` stay PURCHASE only.

**Purchase Stock desk (23 Nov 2026, no migration):** `src/modules/purchase-desk/stock-desk.*`. Tests: `test/stock-desk.e2e-spec.ts`
(+ ledger trail in `test/flow.e2e-spec.ts` BR-07 block, sale issue in `test/br11.e2e-spec.ts` C03). For the Purchase "Stock" pill.
**PURCHASE + MANAGEMENT, read-only** (product owner 23 / 28 Nov 2026). Availability keeps using `GET /inventory/availability` (unchanged).
Purchase-desk conventions (`page`, `page_size` <= 100, csv filters, unknown params 400). Quantities are decimal strings (trim_scale).
- `GET /stock/journal`: the company's `fdn_inventory_journal` rows, newest first, + item code / name, from / to location role + code,
  actor name and the reference resolved by kind: BR06_GRN_LINE / BR06_SUPPLIER_RETURN -> GRN (+ PO, job or SO of the PO);
  BR07_ISSUE / CONSUME / RETURN -> job; BR11_SALE_ISSUE -> SOUT batch + sales order (`reference_document` GRN / JOB /
  SALES_OUTWARD, `reference_label` = that number; null if unresolvable). Filters `movement_type`, `reference_kind`, `location_role`
  (from OR to), `reference_id`, `item_id`, `from` / `to` (YYYY-MM-DD, company timezone, inclusive), `search` (item, GRN / PO / job /
  SOUT / SO number, actor). `counts_by_movement_type` over company + `search` only. Never returns idempotency keys.
- `GET /stock/items`: Item Master (global, all statuses) + created / approved-by names + `bom_usage_count` (assemblies whose LATEST BOM
  revision has the item). Filters `status`, `record_type`, `stock_flag`, `search` (code, name, short description); `counts_by_status`,
  `counts_by_record_type` over `search` only. `GET /stock/items/:id`: + released-by, tracking flags, `used_in[]` (latest revision per
  assembly) and `availability` for the caller's company {allocatable = fdn_allocatable, reserved = Σ ACTIVE reservations, balances}.
- `GET /stock/assemblies`: Assembly Master + `latest_bom_revision`, `bom_lines`, `draft_item_lines` (item not APPROVED / ACTIVE).
  `GET /stock/assemblies/:id?revision=`: + `bom_revisions[]` and the lines of that revision (default latest) with item status /
  `item_requestable`.

**OPEN DECISIONS (Purchase Stock desk, flagged, not resolved):**
1. Roles: PURCHASE + MANAGEMENT (Management view-only, product owner 28 Nov 2026, M-D Inventory / Masters pills); Stores still
   pending a client decision (inventory reads stay role-open, unchanged).
2. No hold concept in the ledger (Figma "− holds n"); IN_TRANSIT balances carry no PO link; no ADJUST writer / adjustment document.
3. Assembly Master has no make / model columns (UI shows `oem_compatibility`); BOM revisions have no draft / released status and no
   "new revision" action (revision = the number lines were added under).
4. Masters writes (`POST /masters/items|assemblies`, `/assemblies/:id/bom`) still have no role guard (approve is PURCHASE); the Stock
   pill does not expose them.

**OPEN DECISIONS (Sales desk reads, flagged, not resolved):**
1. Not built: a responses-feed endpoint (G-S3), a Sales overview/activity endpoint (G-S4), send recipients/email (send has no body).
2. ~~`POST /jobs/:id/quote-responses` is not hardened server-side~~ — RESOLVED 16 Nov 2026 (product owner approved):
   the revision must be the LATEST of its quote (400), must be `SENT` (400, message names the status), and the caller must
   be the Sales employee it was released to (`br04_quote_sales_handoffs.assigned_sales_id`, 403 — same rule as send). The
   quote row is locked during the check. Consequence: BR-05's "never released" authorisation guard is now unreachable
   through the API (no response, so no ref/allocation, can exist for an unsent revision); it stays as defence in depth.
   Tests: `test/sales-quotes.e2e-spec.ts` (guards) + `test/flow.e2e-spec.ts` (BR-05, reordered to record after send).
3. No auto-expiry on `valid_until`; a recorded response never moves BR-04 `quote_status` (stage is derived at read time).
4. Sales sees only quotes assigned to them, never colleagues' (MANAGEMENT keeps `GET /quotes`).

## 4j. Client-confirmed config (26 Nov 2026) — migration 026, src/modules/company-config, `npm run seed:client-config`

The client's final answers. Values are loaded by `scripts/seed-client-config.js` (idempotent; `--create-missing-entities`
creates CHN "Brightech Engineering" if absent); every value stays editable through the SYSTEM_ADMIN endpoint named below.
Tests save + restore every config row they touch, so a test run never wipes the loaded values.
- **Authorisers:** BR-09 `CLAIM_DECISION` = PURCHASE, `GOODWILL_APPROVAL` = PURCHASE, `REFUND_REPLACEMENT_REVIEW` = FINANCE,
  new kind `REPLACEMENT_APPROVAL` = SALES (a REPLACEMENT decision's review uses it when set, else the combined kind)
  (`PUT /support-config/authorities`). BR-10 `FINANCIAL_GRANT` = MANAGEMENT (`PUT /mis/authorities`). BR-08 credit notes and
  BR-06 supplier returns were already FINANCE / PURCHASE (fixed roles, unchanged).
- **`company_policy_config`** (`GET` any role / `PUT /company-config` SYSTEM_ADMIN; omitted = unchanged, null = clear):
  `max_discount_percent` = 5 is ENFORCED by `trg_br04_discount_threshold` (replaces 001's 10% `check4`; unset = 10%).
  STORED ONLY (nothing consumes them yet): customer return window 15 d, supplier return window 15–20 d, return freight payer
  CUSTOMER, quote follow-up 5 d, RMA turnaround target (unset), customer-return authoriser PURCHASE (RMA approver, enforced by BR-12 since 029/031), supplier refund / AP FINANCE
  (BR-13 AP officer, enforced since 032), supplier-return authoriser PURCHASE (enforced by BR-13 since 032), KPI sign-off MANAGEMENT.
- **BR-11** (`PUT /sales-config/policy`): invoice trigger DISPATCH, payment before closure = false, new `advance_policy` = NONE
  (an order with no recorded terms needs no advance; recorded terms still apply). Needs an employee for `updated_by_id`, so CHN
  is skipped until it has a SYSTEM_ADMIN.
- **GST:** PRODUCT_SALE rate 9 + 9 / 18 with `hsn_sac` NULL (allowed only for that row): product HSN is per item
  (`fdn_item_master.hsn_tax`); a product line whose item has no valid HSN is refused. Service SAC 998732 unchanged.
- **One invoice per dispatch:** all jobs on a repair invoice must come from one dispatch batch (`br08_assert_single_dispatch` in
  preview / issue + `trg_br08_invoice_single_dispatch`). Replaces "several dispatched jobs of one customer".
- **Receivables ageing** (BR-10 RECEIVABLES_AGING): NOT_DUE / 0-15 / 16-30 / 31-60 / 60+ days past the due date.
- CHN: GSTIN 33CVKPP7269M2ZP, state 33. Address + bank still empty, so CHN invoicing stays blocked until they are loaded.
- Calendar unchanged (Mon–Fri 09:30–18:30, Sat 09:30–16:00, lunch 13:30–14:15); holidays not loaded (client list pending).

**FLAGGED (needs a schema / product decision, not built):**
1. ~~No-GST customer CASH BILL~~ — BUILT in migration 028 (§4k).
2. ~~Warranty "varies by product"~~ — BUILT in migration 028 as a per-ASSEMBLY term (§4k).
3. Finance-report access authoriser "MD & ACCOUNTS": `br10_authority_config` holds ONE role; MANAGEMENT is set. A second
   (FINANCE) approval needs a model change, and whether both or either must approve is unconfirmed.
4. One invoice per dispatch for PRODUCT sales: a product invoice covers an order's invoiceable quantity and can span several
   outwards; per-outward invoicing needs a source-model change.
5. Every item's `hsn_tax` is currently empty on staging, so product invoicing is refused until HSN codes are entered.
6. Ageing basis (days past due date vs. invoice date) was not stated; the existing due-date basis is kept.

## 4k. Cash bill (non-GST) + per-assembly warranty terms — migration 028 (30 Nov 2026)

Client-confirmed (26 Nov 2026 answers). Tests: `test/flow.e2e-spec.ts` (BR-08 "cash bill (028)", warranty credit note, BR-09
"028: case warranty end"), `test/br11.e2e-spec.ts` ("cash bill (028)"), `test/admin-settings.e2e-spec.ts` ("warranty terms").
- **Cash bill:** `br08_invoices.bill_kind` TAX_INVOICE (default, all existing rows) | CASH_BILL. Same row / same rules as a tax
  invoice (FINANCE only, immutable, receipts, allocations, credit notes, print) but: own FY series `CB/<PREFIX>/<seq>/<YY-YY>`
  (`br08_fy_counters.doc_kind 'CB'`; the invoice unique key is now per bill kind), no customer GSTIN, no place of supply / tax
  regime, every tax column 0, so total = taxable (pre-tax) value (CHECK `br08_invoices_bill_kind_shape`). REPAIR and PRODUCT_SALES.
  `br08_resolve_bill_kind`: TAX_INVOICE needs the customer GSTIN + state ("issue a cash bill instead"); CASH_BILL is refused when
  the customer HAS a GSTIN. API: `bill_kind` on `POST /invoices(/preview)` and `/sales-invoices(/preview)`. Preview omitted =
  automatic from the GSTIN; issue omitted = TAX_INVOICE (a cash bill is always explicit). `GET /invoices/:id/print` adds
  `document_title` (TAX INVOICE / CASH BILL) and `show_tax` (false = print no GSTIN / place of supply / GST rows). The invoice
  queue no longer blocks a no-GSTIN customer: it returns `bill_kind` CASH_BILL. Admin numbering lists the CB series.
- **Warranty terms:** `assemblies.warranty_months` (1-120, NULL = default 3). `br08_job_warranty_months(job)` (job -> unit ->
  group -> assembly) drives the BR-08 WARRANTY_FAILURE credit-note window and the BR-09 case warranty end / status. Edited by
  SYSTEM_ADMIN: `GET /admin/settings/warranty-terms` (+ `search`, `only_set`), `PUT /admin/settings/warranty-terms/:assemblyId`
  `{ warranty_months | null }` (audit `ASSEMBLY_WARRANTY_TERM_SET`). Global (assemblies have no company).

**OPEN DECISIONS (028, flagged, not resolved):**
1. Cash bill amount = the pre-tax value with no GST added (as the client answer and the 247:52979 design show). A GST-registered
   supplier selling to an unregistered (B2C) buyer is normally still liable for GST; Finance / the CA should confirm the cash bill
   is right in law (vs a B2C tax invoice with GST and no buyer GSTIN).
2. Warranty is per ASSEMBLY (the repaired equipment), not per Item Master product: every warranty check today is about a repaired
   job. Product-sale warranty (BR-11 items) is still not modelled (BR-11 open decision 6), so no item-level term was added.
3. The term is read when the check runs, not snapshotted at dispatch / invoice: changing an assembly's term moves open windows.
4. Who owns warranty terms: built as SYSTEM_ADMIN (Admin Settings); the master owner (Purchase / BR-01) may be the right editor.

## 4l. BR-12 customer returns / RMA (product sales) — migrations 029/030, src/modules/br12 (30 Nov 2026)

Source: BR-12 Rev01 client review package (3 SOPs 12A/B/C, decision register 12A-01..12C-10 + D01..D11, adapter proposals;
"CLIENT REVIEW / NOT APPROVED", all 30 recommendations accepted 24 Nov 2026). **The package's fresh-staging SQL is NOT applied**
(it targets br08_invoice_drafts / accounting_posts / credit_note_drafts and its own counters / audit table, which do not exist
here). 029 maps it to this schema (mapping table in the 029 header); 030 = Prisma relation fix (same pattern as 004/010/019).
Tests: `test/br12.e2e-spec.ts` (23 tests: the full story + every SOP mandatory negative test).
- **Ownership:** BR-12 owns requests, decisions, evidence and links only. Stock moves ONLY through `fdn_post_movement` /
  `fdn_reserve` (BR-12 stores the request + the returned journal id = acknowledgement); credit notes and refunds are BR-08 rows;
  replacement shipments are BR-11 rows. BR-12 never creates a BR-02 JIN / Job ID (a genuine repair is LINKED to a NEW job made
  by the normal BR-02 inward, same customer, created after the return was received). Audit = `activity_audit_log`.
- **All writes go through DB functions** (`br12_*`, `br11_*replacement*`, `br08_issue_sales_return_credit_note`); a
  transaction-local `br12.ctx` guard refuses direct DML on every BR-12 / adapter table.
- **12A:** Sales registers against an ORIGINAL BR-11 sales order (customer must equal the SO customer, same company, SO
  VERIFIED / PART_DELIVERED / DELIVERED / CLOSED), multi-line, each line qty <= POD-delivered - already AUTHORISED on other RMAs.
  The CONFIGURED `customer_return_authority_role` authorises / rejects / holds (unset = blocked; the DB re-checks the cumulative
  qty under a lock on the SO lines, so concurrent approvals serialise). Approval needs the configured
  `customer_return_window_days` from the latest POD (ELIGIBLE, else refused), assigns `RMA-<CODE>-000001` (company counter, no
  reset) and snapshots the freight payer. Lines are immutable once registered. Undecided requests can be cancelled.
- **12B:** Purchase records partial receipts `RREC-<CODE>-000001` (only THIS RMA's lines, no over-receipt; another receiving
  company needs an APPROVED custody exception). Verification needs >= 1 RECEIPT_PHOTO per line, then posts RECEIPT into
  QUARANTINE (idempotent key `br12-rq-<line>`); the line becomes QUARANTINED only with the journal id. The last photo of a
  verified line can never be removed. ENGINEER inspects quarantined lines once (NO_FAULT / RETURNABLE / REFURBISH /
  REPAIR_REQUIRED / CUSTOMER_DAMAGE / UNFIT). Purchase can close the unreceived remainder of a line (reason).
- **12C dispositions** (Purchase; quarantined + inspected; sum of qty <= received): RESTOCK (inspection NO_FAULT / RETURNABLE ->
  ledger TRANSFER QUARANTINE -> MAIN_STORE), QUARANTINE / REFURBISH (stay in quarantine), REJECT (ledger ISSUE out of
  QUARANTINE back to the customer, ref required), REPLACE (BR-11 replacement outward), CREDIT / REFUND (BR-08), REPAIR_INWARD
  (inspection REPAIR_REQUIRED -> link a new BR-02 job). `br12_disposition_done()` verifies each handoff against the OWNING rows
  (acknowledged journal / dispatched replacement outward with its ledger ISSUE / issued SALES_RETURN credit note / refunds =
  credit-note total / linked job), never a BR-12 flag.
- **BR-08 adapter:** `br08_credit_notes.reason_code` SALES_RETURN = PARTIAL, line-based (`br08_credit_note_lines`: returned qty x
  the invoiced unit price, tax at the invoiced line rates; credited <= invoiced per line). Same CN series, FINANCE only,
  immutable; it does NOT cancel the invoice, release its quantity or reverse payments (invoice / BR-11 order accounting
  unchanged). One cancelling credit note per invoice is still enforced (partial unique index). Issued only through
  `POST /return-credit-requests/:id/issue-credit-note` (the request matched the live PRODUCT_SALES invoice line; none = held,
  12C-07). `br08_customer_refunds` (`POST /credit-notes/:id/refunds`, FINANCE, `Idempotency-Key`): only against a SALES_RETURN
  credit note, customer must match, refunds <= credit-note total AND <= money actually received on the invoice (031), bank
  reference required, append-only; same key + same
  refund returns the same posting, a different refund on a used key = 409. `GET /credit-notes/:id/sales-return`
  (`refundable_paise` = max(0, min(`credit_note_remaining_paise`, `invoice_paid_paise` - `invoice_refunded_paise`)) — the
  same two caps as the guard, so the UI never offers more than the server accepts).
- **BR-11 adapter:** `br11_replacement_outwards` (`/replacement-outwards`, PURCHASE), separate from sales-order outwards so the
  original line's shipped / invoiceable qty never changes (no double billing). Customer / item / line come from the original
  sale (DB guard); needs a REPLACE disposition (received + inspected) or an APPROVED advance-replacement exception. Dispatch
  needs the packing photo + custody handover evidence, then `fdn_reserve` (confirmed stock, else INSUFFICIENT_STOCK 409) +
  ISSUE out of MAIN_STORE + reservation CONSUMED, numbered `ROUT-<CODE>-000001`; POD -> DELIVERED.
- **Advance replacement** (before the return arrives): Sales / Purchase request (consent + commercial-risk evidence), the
  CONFIGURED `REPLACEMENT_APPROVAL` role decides (not the requester); approval creates the replacement request; the unit's
  later REPLACE disposition settles it.
- **Closure** (Purchase, `br12_closure_blocker`): REJECTED = no receipts + a Sales REJECTION / OUTCOME / CLOSURE communication
  after the decision (no fake receipt / GRN); AUTHORISED = every receipt VERIFIED, every line received + closed-short =
  authorised, every received qty disposed, every disposition handoff verified, a Sales OUTCOME / CLOSURE communication after
  the last disposition. Closing never touches the BR-11 order or BR-08 documents.

**CONFIG GATES (CLIENT-UNCONFIRMED, unset = BLOCKED with the reason, never defaulted):**
- RMA authority = `company_policy_config.customer_return_authority_role` (loaded value PURCHASE since 30 Nov 2026: Sales
  registers, Purchase approves, SOP 12A-01). 031 adds maker-checker: the registering employee can never decide the return.
- Return window = `customer_return_window_days` (15 loaded); exclusions / per-customer accepted terms are NOT modelled (12A-03, D01).
- Advance replacement approver = `br09_authority_config.REPLACEMENT_APPROVAL` (loaded SALES).
- Cross-company custody approver = `company_policy_config.cross_company_custody_authority_role` (NEW in 029, unseeded):
  every cross-company receipt is blocked until it is set.
- SLA: not activated (12C-10 / D05); reads return `sla.status = PENDING_CONFIG` (no due dates, no breach).

**OPEN DECISIONS (BR-12, flagged, not resolved):**
1. ~~RMA authority conflict~~ RESOLVED 30 Nov 2026: approver = PURCHASE (seed-client-config.js) + maker-checker (031).
2. Cross-company receipts post to the SELLING company's ledger (QUARANTINE); no inter-company stock transfer / custody
   reconciliation exists (D03).
3. Inspection is required before EVERY disposition (the SOP's "where applicable" is undefined).
4. QUARANTINE / REFURBISH dispositions are terminal for the RMA; the refurbish work and later scrap / supplier claim are not
   modelled. REJECT ships the goods back as a ledger ISSUE with a reference only (no delivery-challan document).
5. ~~Refund not reconciled against payment~~ RESOLVED by 031: a refund must fit min(credit note un-refunded, invoice
   amount_paid_paise - refunds already posted against that invoice's sales-return credit notes); else "refund exceeds the
   amount received from the customer". Still open: the cap does not net off the invoice balance the customer still owes
   (a part-paid invoice can be refunded up to what was paid), and settling a credit note against an open invoice
   (adjustment instead of refund) is undefined; bank-clearing reconciliation stays manual (D08).
6. Replacement price / spec differences (12C-03) are not modelled: a replacement ships the same item at no charge.
7. Return logistics events / freight exceptions beyond the payer snapshot are not modelled (12A-10).
8. Repair inward links an existing NEW BR-02 job; the BR-09 case link (12B-10 "linked to BR-09") is not automated.
9. The INELIGIBLE (outside-window) path has no override approver (12A-03): approval is simply refused.

## 4m. BR-13 supplier returns & AP recovery — migration 032, src/modules/br13 (30 Nov 2026)

Source: BR-13 Rev01 client review package (SOPs 13A/B/C, register 13A-01..13C-10 accepted + 15 pending gates, BR-06 / BR-08
adapter proposals; "CLIENT REVIEW / NOT APPROVED"). **The package's fresh-staging SQL is NOT applied**; 032 maps it to this schema
(mapping table in the 032 header). No Prisma fix migration was needed. Tests: `test/br13.e2e-spec.ts` (25 tests: the full story +
the 20 mandatory negatives N1..N20).
- **Ownership:** BR-13 owns requests, decisions, evidence and links. Return quantities = BR-06 rows (`br06_supplier_returns` /
  `br06_supplier_return_lines`, the source identity); stock = ledger (`fdn_post_movement` / `fdn_reserve`, BR-13 stores the journal
  id); credits / refunds = BR-08 supplier-AP rows. Never a BR-02 Job ID. Customer AR tables (`br08_invoices` / receipts / credit
  notes) are never used. All writes go through `br13_*` / `br06_*` / `br08_*` DB functions; a transaction-local `br13.ctx` guard
  refuses direct DML on every BR-13 / BR-06 return / supplier-AP table.
- **13A (Purchase registers, configured authority decides):** a case = one PO + its original GRN + source GRN lines, each with a
  source location: MAIN_STORE / QUARANTINE (posted stock), UNPOSTED (received - accepted - rejected - held on a POSTED line, never
  stocked) or NOT_RECEIVED (shortage: ordered - received, reason SHORTAGE_CORRECTION only, nothing ships). Hard BR-06 limit
  (`br06_return_line_eligible`: GRN quantities less every earlier return, legacy + BR-13) refuses; the ledger custody check
  (`br06_return_custody_shortfall`: MAIN allocatable = on hand - every ACTIVE reservation, so issued / consumed / reserved stock is
  excluded; QUARANTINE balance less other open returns) puts the case ON_HOLD instead. Authorisation = `supplier_return_authority_role`
  (seed PURCHASE), never the registrant (maker-checker); it locks the GRN lines and re-checks both (a shortfall -> AUTO_HOLD event, no
  error), needs a DEFECT_PHOTO per physical line and an ENGINEER opinion on WARRANTY_DEFECT lines, assigns `SRN-<CODE>-000001` and
  reserves MAIN_STORE stock (`fdn_reserve`, ref `BR13_SUPPLIER_RETURN_HOLD`). Lines are immutable once registered.
- **Formal claim** is BLOCKED until `company_policy_config.canonical_supplier_master_live` is true AND the PO names an ACTIVE
  `fdn_suppliers` row; until then only the draft on the PO supplier snapshot exists. Every AP request needs the formal claim.
- **13B outward (Purchase):** own series `VOUT-<CODE>-000001`. Pack gate per line (part number = item code, qty = line qty, serial)
  + >= 1 PACKING_PHOTO per line before handover. Handover = actual collection (collected-by + custody evidence; COURIER needs
  tracking): posted stock -> `fdn_post_movement` SUPPLIER_RETURN into the SUPPLIER_RETURN location, reference_kind
  `BR13_VENDOR_OUTWARD`, idempotent `br13-vo-<outward line>`, journal id stored in `br13_inventory_postings`; the MAIN reservation is
  consumed (remainder re-reserved); QUARANTINE qty is added to `br06_grn_lines.returned_quantity`. UNPOSTED goods -> a
  `br13_custody_releases` row, NO ledger movement. Supplier acknowledgement per outward line (accepted / rejected / disputed qty, date
  between handover and today, evidence), partial allowed; `ack_status` / `supplier_ack_status` are derived (FULL only when the whole
  return qty is handed over AND acknowledged). Disputed qty opens a dispute (Purchase resolves).
- **Replacement** (BR-06, STORES_QUALITY): `POST /supplier-return-source-lines/:id/replacement-grn` creates a NEW GRN on the ORIGINAL
  PO line (`br06_grn_lines.replacement_of_return_line_id`), qty <= replacement-type remedy qty - already received. It is a normal GRN:
  photo gate, post (accepted -> MAIN_STORE = QC release) and ledger receipt. Available only once posted with the MAIN receipt. A
  replacement never advances the PO to RECEIVED. A wrong replacement = a NEW case on the replacement GRN (`linked_from_case_id`).
- **13C remedies (Purchase, per case line, qty <= handed over, or the claimed qty of a shortage line):** REPLACEMENT /
  ALTERNATE_PRODUCT / SUPPLIER_REPAIR (done = replacement GRN posted + accepted into MAIN), VENDOR_CREDIT / SUPPLIER_REFUND
  (amount > 0; done = Finance-posted AP entries cover it), REJECTION (done when recorded), PARTIAL_SETTLEMENT (needs the configured
  `supplier_writeoff_authority_role`, approver != recorder; done = approved + AP for any amount). `br13_remedy_done()` checks the
  owning rows.
- **BR-08 supplier-AP adapter (separate):** `br08_supplier_invoice_refs` (the configured AP officer registers the ORIGINAL supplier
  invoice of a PO: number, date, currency = PO currency, taxable / tax / total / paid paise; append-only) -> `br13_ap_requests`
  (Purchase, `Idempotency-Key`; formal claim required; invoice must be of the case PO + supplier; amount <= remedy amount, <= line
  value = qty x PO rate x 100 x invoice total / taxable, credits <= invoice total, refunds <= paid; same key + same request = same row,
  else 409) -> `br08_supplier_ap_postings` (configured AP officer, `Idempotency-Key`; a BEFORE INSERT trigger re-checks company,
  supplier, invoice, kind, amount, currency, caps and requires the posted AP document ref + a bank ref for a refund; append-only).
  Correspondence is never payment. `GET /supplier-ap-requests` = Finance inbox.
- **Closure (Purchase, `br13_closure_blocker`):** AUTHORISED case with lines; every physical line fully handed over with a ledger
  acknowledgement (or custody release) and no DRAFT outward; every line fully remedied and every remedy verified; no open dispute;
  >= 1 supplier communication; reviewer evidence on the close call. Closing never touches the PO, GRN, ledger or other modules.
- **Legacy BR-06 supplier return** (`POST /grn-lines/:id/supplier-return`) now skips quarantine qty committed to a live BR-13 line.
- Reads: `GET /supplier-returns` (list), `/supplier-returns/:id` (detail incl. lines, outwards, acks, disputes, AP, blockers, config,
  `sla.status = PENDING_CONFIG`), `/supplier-returns/metrics` (BR-10: `PENDING_SOURCE`, never zeros), `/supplier-invoices?po_id=`.

**CONFIG GATES (CLIENT-UNCONFIRMED, unset = BLOCKED with the reason, never defaulted):**
- Return authority = `supplier_return_authority_role` (seed PURCHASE, now ENFORCED) + maker-checker. No monetary limits (AUTH-02).
- AP officer = `supplier_refund_authority_role` (seed FINANCE, now ENFORCED): supplier-invoice registration + AP posting.
- Canonical Supplier Master = `canonical_supplier_master_live` (NEW, unset): formal claim + AP requests blocked (MASTER-01).
- Write-off / goodwill = `supplier_writeoff_authority_role` (NEW, unseeded): PARTIAL_SETTLEMENT blocked.
- Supplier return window (15-20 d) stays STORED ONLY: no universal window (13A-04). Supplier warranty terms not modelled.
- SLA OFF (CAL-01): `PENDING_CONFIG`. BR-10 supplier metrics: `PENDING_SOURCE` (BR10-01). No statutory GST / AP engine (AP-03):
  postings record the external AP document reference only.

**OPEN DECISIONS (BR-13, flagged, not resolved):**
1. Supplier invoice amounts and the paid amount are Finance-ENTERED (no AP / payables module); the paid amount can't be amended
   (append-only) -- a later payment needs a new decision. PO lines carry no tax, so the tax basis is the invoice's tax / taxable ratio.
2. MAIN_STORE custody is checked company-wide per item (`fdn_allocatable`), not per GRN batch (the ledger has no batch / lot).
3. Engineer opinion is required only for WARRANTY_DEFECT lines ("where needed" undefined).
4. ALTERNATE_PRODUCT is received on the ORIGINAL PO line (same item); a different item needs a new PO (not modelled).
5. REJECTION (supplier refuses the claim) closes the line with no follow-up (goods back / write-off are separate decisions).
6. The Stores desk "received over all GRNs" counts replacement GRN quantity (PO RECEIVED does not).
7. Who may raise / resolve disputes and record acknowledgements: built as PURCHASE only (Stores may need acknowledgement entry).

**Returns polish (1 Dec 2026, no migration).** Tests: `test/br12.e2e-spec.ts` (inspection + reads), `test/br13.e2e-spec.ts` (authorisation
gates + N19 reads).
- **Employee names (additive):** `GET /return-cases/:id` and `GET /supplier-returns/:id` add `registered_by_name`, `decided_by_name`,
  `closed_by_name` and `employee_names` = { employee id -> full_name } for EVERY actor id anywhere in the response (registered / decided /
  received / verified / inspected / requested / issued / sent / recorded / handed over / packed / raised / resolved / settlement-approved /
  posted by …), resolved in one query restricted to the caller's company (`src/common/database/employee-names.ts`). List rows add
  `registered_by_name`; `GET /credit-notes/:id/sales-return` adds `employee_names` (refund posters); `GET /supplier-ap-requests` adds
  `posted_by_name`; `GET /supplier-invoices` adds `registered_by_name`.
- **Engineer returns worklist:** `GET /engineer/returns` (ENGINEER only, company-wide: no assignment exists for returns and both actions are
  open to any active engineer; `src/modules/purchase-desk/engineer-returns-desk.*`). `BR12_INSPECTION` = a QUARANTINED BR-12 receipt line with
  no technical inspection on an AUTHORISED RMA; `BR13_OPINION` = a BR-13 WARRANTY_DEFECT case line with no engineer opinion on a REGISTERED /
  ON_HOLD / AUTHORISED case. Rows: kind, target_id (receipt line / case line id), case id / number / status, customer or supplier, item, qty,
  reason, detail (receipt condition / reason code), photo count, waiting_since; oldest first. `kind` (csv), `search` (case no., customer /
  supplier, item), paging, `counts_by_kind` (search only). No money. Frontend: `/jobs/returns` (+ inspect / opinion screens).

## 4n. Password reset (admin-driven) + forced change — migration 035, src/modules/auth (7 Dec 2026)

Email delivery is NOT configured (no mail provider / env keys, no email column on `employees`), so the reset path is
admin-driven. Self-service email reset is OPEN_CLIENT_DECISIONS B-83. Tests: `test/password-reset.e2e-spec.ts`; UI flow
`brightech-frontend/e2e/flows/11-password-reset.spec.ts`.
- **035:** `employee_credentials` + `must_change_password`, `session_version` (default 1), `password_reset_at`,
  `password_reset_by_id`; refresh `revoked_reason` + PASSWORD_RESET / PASSWORD_CHANGED; `auth_events` + PASSWORD_RESET_REQUESTED /
  PASSWORD_RESET_BY_ADMIN / PASSWORD_CHANGED / PASSWORD_CHANGE_FAILED.
- **Session invalidation:** access tokens carry `sv` (= session_version at issue; tokens without it count as 1). `JwtAuthGuard`
  is now async and reads the credential's state through `SessionStateService` (30 s cache, dropped at once by a reset / change on
  this instance): `sv` older than the DB = 401 "session ended". A reset / change bumps the version AND revokes every live refresh
  token, so all sessions end immediately (other API instances, if ever added, within 30 s).
- **Forced change:** while `must_change_password` is set every route answers 403 `{ error: 'PASSWORD_CHANGE_REQUIRED' }` except
  routes marked `@AllowPendingPasswordChange()` (`GET /auth/me`, `POST /auth/change-password`; login / refresh / logout are public).
  Login still succeeds; `user.must_change_password` (login / refresh / me) tells the UI to open `/change-password`.
- `POST /auth/forgot-password` (public, `{login_id}`): always `{ message: 'Contact your System Admin to reset your password.',
  reset_mode: 'ADMIN' }` whatever the login; audited (employee id when known, reason UNKNOWN_LOGIN otherwise); 429 after 5 per login
  ID or 50 per client IP in 15 min (same 429 for any login).
- `POST /auth/change-password` (any signed-in user, `{current_password, new_password, confirm_password}`): wrong current = 400
  (not 401, so clients don't refresh) + PASSWORD_CHANGE_FAILED, 5 failures / 15 min = 429; rule = `password-policy.ts` (10-72
  chars, 3 of lower / upper / digit / symbol, not containing login ID or employee code, not one repeated char; mirrored in the UI's
  `src/auth/passwordPolicy.ts`); must differ from the current one. Bumps the version, revokes all refresh tokens, returns a NEW pair
  (+ `sessions_ended`).
- `GET /admin/users` + `POST /admin/users/:employeeId/reset-password` (SYSTEM_ADMIN, own company from the token; other company /
  unknown = 404 "User not found."; own account = 400). Reset = 14-char random temporary password (CSPRNG, unambiguous alphabet,
  always passes the rule) returned ONCE (`Cache-Control: no-store`), never stored in clear or logged; must_change = true; version + 1;
  refresh tokens revoked. Audit: `auth_events` PASSWORD_RESET_BY_ADMIN (reason `BY_ADMIN <admin code>`) + `activity_audit_log`
  `AUTH_PASSWORD_RESET_BY_ADMIN` (actor = admin, entity = target credential, before / after flags + version, no password).
  30 resets / hour / admin. Rate limiters are in memory (one API instance).

**OPEN DECISIONS (password reset, flagged, not resolved):**
1. Email reset not built (B-83). Password rule, expiry / history (B-84) and who may reset (B-85) are developer defaults.
2. Fastify has no `trustProxy`, so behind Railway's proxy `req.ip` (per-IP forgot-password limit, `auth_events.ip_address`) is
   the proxy's address: the 50 / 15 min IP limit is effectively shared by everyone. The per-login limit still holds. Setting
   `trustProxy` needs to know Railway's proxy hops.
3. Deactivating an employee still takes effect at the next refresh (the guard checks the session version, not `is_active`).
4. An admin cannot unlock / deactivate logins from the Users screen (no rule given); `login_active` is shown read-only.

## 4o. Master-data onboarding (customers, suppliers, equipment models, items + HSN) — migrations 036/037, src/modules/master-data (8 Dec 2026)

Why: a new client / supplier / part could only be added by seed or raw API, so nobody could onboard one in the UI (and no item
had an HSN code, which blocks product invoicing). Sources: BR-01B workbook (IM / AM fields, duplicate review IM-030 / AM-024)
+ BR-01C (customer / supplier fields, D02 / D03 approvers pending). Tests: `test/master-data.e2e-spec.ts` (18); UI
`e2e/mandatory.spec.ts` (5 new cases) + `e2e/flows/12-master-data.spec.ts`.
- **036:** customer columns trade_name / contact_person / whatsapp / pan / duplicate_review_note / created_by / decided_* /
  decision_note; the same on `fdn_suppliers` (+ contact, mobile, email, address, state, material scope, lead time) and on
  `assemblies` (equipment models). `company_policy_config.customer_approval_authority_role` (**UNSEEDED = approval BLOCKED,
  CLIENT-UNCONFIRMED**, SYSTEM_ADMIN sets it in Settings › Authorisers). 037 dropped 036's `supplier_approval_authority_role`
  and activated any 036-created PENDING / DRAFT supplier (audit `MDM_SUPPLIER_ACTIVATED_037`). Codes:
  `mdm_next_customer_code` (`CUST-<CODE>-000001`, company counter kind CUST), `mdm_next_global_code` (`SUP-00001`, `EQM-000001`),
  `fdn_next_master_code` (12-digit CC SS TT + sequence; the class must be an active `fdn_code_dictionary` row).
- **Customers** (`/customers`): SALES creates / edits (PENDING_APPROVAL or REJECTED only; editing a REJECTED one resubmits);
  the configured approver approves / rejects (reason). JIN keeps accepting PENDING + APPROVED; BR-11 enquiry now refuses a
  REJECTED / INACTIVE customer (pending allowed, 11A-03 gates quote issue); invoices need APPROVED (D6, unchanged).
- **Suppliers** (`/suppliers`, global table): **no approval step** (product owner, 8 Dec 2026: Purchase owns suppliers end to
  end). `POST /suppliers` (PURCHASE) inserts ACTIVE with approved_by / approved_at = creator / now. No approve / reject / PATCH
  route (removed in 037). The only downstream status reader is BR-13 `br13_formal_claim_blocker` (needs ACTIVE), so a new
  supplier qualifies at once (the separate `canonical_supplier_master_live` gate still applies).
- **Equipment models** (`/equipment-models`, the `assemblies` table a JIN picks): PURCHASE creates; since 30 Dec 2026 (migration 059,
  B-161) a Purchase-created model is APPROVED at creation (decided_by = creator, audit CREATED + APPROVED; the D6 invoice guard and the
  approve / reject routes for a still-PENDING model are unchanged); approve / reject (a model
  used on an inward group cannot be rejected).
- **Items / assemblies** (Masters API): `item_code` / `assembly_code` optional (server-issued); `POST /masters/items|assemblies`
  are now `@Roles(PURCHASE)`; `hsn_tax` on create; `PATCH /masters/items/:id` (PURCHASE all operational fields, FINANCE
  `hsn_tax` only); `GET /masters/items-hsn` (+ `live_items_missing_hsn`), `GET /masters/code-dictionary`, `POST /masters/duplicate-check`.
- **Duplicate review** (all four): `duplicate_review_note` mandatory (since 28 Dec 2026 / migration 056: OPTIONAL on customers,
  suppliers and items, product owner, B-140; still required on equipment models + Assembly Master); same GSTIN = 409 `DUPLICATE` (blocking); same normalised name
  = 409 `DUPLICATE_SUSPECTED` unless `confirm_not_duplicate: true`; similar name / same phone / email / alias = advisory
  (`POST …/duplicate-check` returns them while the user types). Audit `MDM_*` / `FDN_ITEM_*` rows on every write.
- `GET /master-data/config` (any role): approver roles + `can_create_*` / `can_approve_*` / `can_edit_hsn` for the caller.
- UI: Sales `/s/customers` + "+ New customer" inside New enquiry; Purchase Stock › Equipment models / HSN codes / Suppliers /
  Customers + New item / New assembly / Approve; Finance `/f/masters` (HSN codes, customers, suppliers); Management
  `/mg/masters/customers|suppliers`; Admin `/a/masters`.

**OPEN DECISIONS (master data, flagged; OPEN_CLIENT_DECISIONS.md B-86..B-97; B-87 resolved = no supplier approval):** customer
approver unset; no maker-checker (customers / items; N/A for suppliers); item / assembly / equipment approver = PURCHASE (BR-01B proposes technical + steward); code formats + item code
issued at draft save; same GSTIN hard-blocked (branches); approved customers and saved suppliers cannot be edited; Purchase cannot create
customers (walk-in repair); BR-01C party type / vertical / credit limit / multi-contact / supplier quality not modelled; HSN editable
by Finance + Purchase at any status; enquiry API accepts a pending customer (UI picker approved-only); BR-01A dictionary not loaded
(4 item classes, 1 assembly class).

## 4p. Batch 9 Dec 2026 — migrations 038–045 (repair without parts, partial POD, customer dedupe, job hold / cancel, notifications)

Tests: `test/job-lifecycle.e2e-spec.ts` (038 / 041 / 042 / access locks), `test/br11.e2e-spec.ts` (039 partial POD + short-close),
`test/master-data.e2e-spec.ts` (040). Decisions B-98..B-106 + section 4 items 8–11 in OPEN_CLIENT_DECISIONS.md.
- **038 labour-only repair:** `br07_repair_start_blocker(job, engineer)` (text or NULL; also returned as `repair_start_blocker`
  on `GET /jobs/:id/repair-status`) replaces the "material acknowledged" gate: zero parts is fine; parts issued to the engineer
  must be acknowledged; a COMMITTED BR-05 reservation not yet issued blocks (B-98). The BR-08 waiver stays for no-charge jobs.
- **039 short delivery:** several DELIVERED PODs per outward line (cap = shipped − delivered so far); the outward line is
  DELIVERED when they add up. `POST /sales-order-lines/:id/short-close` (PURCHASE, reason) → `br11_line_short_closures`
  (append-only, qty = accepted − delivered, refused while reserved / on a DRAFT outward); effective qty = accepted − short-closed
  drives order status, closure and `br11_v_sales_order_lines.outstanding_delivery_qty` (+ `short_closed_qty`). 043 = Prisma fix.
- **040 customers:** `customer_approval_authority_role` default PURCHASE (loaded for every company, audit
  `MDM_CUSTOMER_APPROVER_DEFAULT_040`). `mdm_guard_customer_unique` (trigger, per company, advisory lock) refuses a second
  customer with the same GSTIN (case-insensitive) or phone (`mdm_phone_key` = last 10 digits of mobile / WhatsApp); API = 409
  `DUPLICATE` with `duplicates[]`. Not a unique index: staging holds legacy duplicate test rows (grandfathered; an UPDATE that
  keeps GSTIN / phones is not re-checked). Test fixtures use `uniqueGstin()` / `uniqueMobile()` from test/helpers.ts.
- **041 job hold / resume / cancel:** `POST /jobs/:id/hold|resume|cancel` (PURCHASE, reason for hold / cancel), `GET
  /jobs/:id/status-history`. `job_status_history` + audit `BR02_JOB_ON_HOLD|RESUMED|CANCELLED` + `job_hold_events`
  (pause_sla false, B-101). DB: CANCELLED is terminal; ON_HOLD only → CLOSED / CANCELLED / resume (tx flag `jms.job_resume`);
  no new inspection / repair session, test run or material issue on a held / cancelled job. `br02_job_cancel_blocker` lists
  what blocks a cancel (live invoice, dispatched, unreturned parts, unissued reservation, open PO, open session).
- **Priced reads locked:** `/quotes/:id`, `/jobs/:id/quotes` = PURCHASE / SALES / MANAGEMENT / FINANCE; quote responses = PURCHASE
  / SALES / MANAGEMENT; BR-11 enquiries / quotes / orders / outwards reads = SALES / PURCHASE / FINANCE / MANAGEMENT; `POST
  /masters/assemblies/:id/bom` = PURCHASE.
- **042 notifications** (src/modules/notifications): `user_notifications` (per employee; written ONLY by the DB:
  `ntf_on_audit` AFTER INSERT trigger on `activity_audit_log` — errors swallowed, never breaks a write — and
  `ntf_run_reminders(company)`), `notification_outbox` (SUPPRESSED while `company_policy_config.notifications_enabled` is false,
  the default; QUEUED otherwise), `notification_templates` (seeded unapproved = never sent). API: `GET /notifications`,
  `/unread-count`, `POST /:id/read` (own only, else 404), `/read-all`; SYSTEM_ADMIN `GET|PUT /notifications/settings`,
  `GET /notifications/outbox`, `POST /notifications/run`. Scheduler: every `NOTIFICATIONS_INTERVAL_MS` (15 min) under an advisory
  lock; `NOTIFICATIONS_SCHEDULER=off` disables. Providers (src/modules/notifications/providers.ts) read credentials from env
  only (`SMTP_*` via optional nodemailer, `WHATSAPP_ACCESS_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID`, `SMS_GATEWAY_URL` / `_TOKEN`) —
  **STUBBED: never run against a live provider; client credentials pending.** To add an alert: a new `WHEN` in `ntf_on_audit`
  (CREATE OR REPLACE in a new migration, from the LATEST definition: 045) keyed on the audit action. 044 = deep links matched to
  the UI routes; 045 = alias fix (never alias a table `r` inside ntf_on_audit: it collides with the record variable).
- **Repair billing + warranty desk reads** (src/modules/br08/br08-desk.*, src/modules/br09/br09-desk.*, for the UI screens
  /p/dispatch, /f/repair-invoices, /f/receipts, /f/credit-notes/:id, /s|/p|/f/warranty, /jobs/warranty):
  `GET /dispatch/ready-jobs`, `/dispatch-batches` (register), `/repair-invoice-queue`, `/invoice-register`,
  `/support-desk/cases|customer-jobs|repeat-candidates|credit-note-requests`, `/engineer/support-assessments`; detail reads gained
  names. Role locks: invoices = FINANCE / MANAGEMENT / SALES; credit notes + payments = FINANCE / MANAGEMENT; challans + PURCHASE;
  batches = PURCHASE / FINANCE / MANAGEMENT; job billing = SALES / FINANCE / MANAGEMENT; support case = all but STORES / ADMIN.
  Tests in `test/flow.e2e-spec.ts` (BR-08 / BR-09 blocks).

## 4q. Photos everywhere + Indian mobile rule — migration 046 (12 Dec 2026)

Tests: `test/photos.e2e-spec.ts` (upload -> attach -> reopen as Purchase / Management, bytes identical; other company 403),
`test/master-data.e2e-spec.ts` (phone rule). UI: `e2e/layout-check.spec.ts` (overlap fixtures).
- **Upload bytes in Postgres:** `file_upload_blobs` (046, append-only; trigger checks size + SHA-256 against `file_uploads`).
  `POST /uploads` writes the blob in the same tx as the metadata; the disk copy under UPLOAD_DIR is only a best-effort cache.
  `GET /uploads/:id` reads the blob first, else the pre-046 disk file. Why: Railway has no volume, so every redeploy wiped
  the disk (13 of 15 BLR uploads were 404 on 12 Dec). `npm run uploads:backfill [-- --execute]` copies bytes still on a
  machine's disk into Postgres (staging / local only). Files whose bytes exist nowhere cannot be recovered (upload again).
- **Job photos:** `job_photos` (046) = optional engineer CUSTODY / REPAIR photos (only the current accepted engineer, job not
  CLOSED / CANCELLED, file must be an `/api/uploads/<id>` of the same company; append-only; audit `JOB_PHOTO_ADDED`).
  `POST /jobs/:id/photos` (ENGINEER), `GET /jobs/:id/photos` (any role in the company: UNIT verification photos + CUSTODY +
  INSPECTION media + REPAIR, `viewable` = a server upload; false for old `pending-upload://` / `s3://` references).
- `GET /purchase-orders/:id` (and the Management whitelist) GRN summaries add `photos[]` (Stores' GRN line photos).
- **Mobile numbers:** `@IsIndianMobile()` (`src/common/validation/indian-mobile.ts`): 10 digits starting 6-9, optional +91 / 0,
  spaces / dashes allowed; message "<Field>: enter a valid 10-digit mobile number." Customer + supplier mobile / WhatsApp.
  "Phone / email" contact fields (BR-09 case `contact_detail`; the BR-04 RFQ invite contact is copied from the Supplier Master since 058) use
  `@IsEmailOrIndianMobile()`. Lookups (duplicate check) stay lenient. `npm run phones:check` lists stored rows that fail the
  rule (12 Dec staging: customer CUST-BLR-000093, supplier SUP-00016).

**OPEN DECISIONS (046, flagged, not resolved):**
1. Landlines are refused in the mobile fields (the rule asked for mobiles only); there is no separate landline field.
2. Suppliers have no edit path (master-data decision), so SUP-00016's invalid mobile can only be fixed by a new supplier or a
   future edit endpoint; customers can be edited only while PENDING / REJECTED (CUST-BLR-000093 is APPROVED).
3. Blobs have no retention / size quota beyond UPLOAD_MAX_BYTES; Postgres size grows with every photo (object storage later).

## 4r. Tester / client feedback batch — migration 047 (14 Dec 2026)

Tests: `test/nav-counts.e2e-spec.ts`, `test/send-document.e2e-spec.ts`, `test/master-data.e2e-spec.ts` (mobile required),
`test/mandatory-service-intake.e2e-spec.ts` (courier AWB, inspection timer). Decisions B-111..B-115 in OPEN_CLIENT_DECISIONS.md.
- **Mobile mandatory (S1 / P3, client-requested):** `CreateCustomerDto.mobile` / `CreateSupplierDto.mobile` = `@IsNotBlank` +
  `@IsIndianMobile` ("Mobile is required."). `PATCH /customers/:id` refuses a save that leaves the customer with no mobile
  (legacy rows add it on their next edit). DB columns stay nullable (legacy rows; never a NOT NULL on populated data).
- **Inward channel (P1):** `receipt_channel` required ("Receipt channel is required…"); COURIER needs `courier_awb` (docket / AWB).
- **Inspection gate (E1):** `POST /inspection-reports/:id/submit` = 400 "Start the inspection timer before submitting the inspection
  report." unless a `br03_inspection_sessions` row exists for the job AND the engineer's CURRENT assignment (any state).
- **Nav badges (P4, 047 `nav_tab_views`):** `GET /notifications/nav-counts` (any role) = `{ unread, tabs[{ key, label, pending, fresh }] }`;
  keys are the UI nav paths. Per-role sources live in `src/modules/notifications/nav-counts.service.ts` (`SOURCES`, each a read-only
  company-scoped query returning `ts` = when the item started waiting); Management / Admin = `pendingMyApproval` (BR-10). `fresh` =
  items with `ts` after the caller's `nav_tab_views.seen_at` for that key (all if never opened). `POST /notifications/nav-seen
  {nav_key}` upserts the stamp (400 for a key the role has no count for). The UI bell reads `unread` from the same response.
  To add a count: one more `Source` (query + nav key) — nothing is stored.
- **Send document (S2):** `POST /notifications/send-document {document_kind REPAIR_QUOTE | PRODUCT_QUOTE | INVOICE, document_id,
  channel EMAIL | WHATSAPP}` (quotes SALES / PURCHASE, invoices FINANCE) → one `notification_outbox` row with `channel` preset
  (SUPPRESSED while `notifications_enabled` is false, else QUEUED), payload {document_number, amount, due_date, manual}, audit
  `NTF_DOCUMENT_SEND_REQUESTED`; returns `will_send` + `blockers[]` (switch off, template missing / unapproved, provider not
  configured, no recipient address). The dispatcher now only tries the preset channel. **STUBBED: no live provider; client
  credentials (section 4 items 8-9) + template approval (B-105) pending.** No PDF attachment / customer link (B-111).
- `PgService.tx` / `readOnly`: a connection reset while a client is checked out is now logged and the connection destroyed
  (release(err)) instead of crashing the process (unhandled 'error' on the pg Client).

## 4s. Release to Sales reaches the Sales person + one login per department — migration 048 (14 Dec 2026)

Tests: `test/release-to-sales.e2e-spec.ts` (+ `test/sales-quotes.e2e-spec.ts` key list). Decisions B-116..B-118.
- Repair quote release already REQUIRED one active Sales person (DTO + `br04_quote_sales_handoffs.assigned_sales_id NOT NULL`).
  The release drawer now pre-selects the only active Sales user when there is exactly one. The assigned person sees the quote
  in `GET /sales/quotes` (To send + dashboard), the bell (`QUOTE_TO_SEND`, 045) and the `/s/to-send` badge.
- **Safety net:** a quote whose handoff Sales person is no longer an active SALES employee of the company (`ORPHAN_SQL` in
  `sales-quotes.service.ts`) is returned to EVERY Sales user (`assignee_active=false`, `assigned_sales_name`) and counted on
  their `/s/to-send` badge. `POST /quotes/:id/take-over` (SALES; latest revision RELEASED_TO_SALES / SENT; refused while the
  assignee is still active) moves the handoff to the caller, audit `BR04_QUOTE_SALES_TAKEN_OVER`; send / responses then work.
- **Product quotes:** the Sales person is the enquiry owner (`br11_sales_enquiries.sales_owner_id`, immutable). 048 re-creates
  `ntf_on_audit` from 045 + `BR11_QUOTE_ISSUED` -> "Product quote ready to send" to that owner. `GET /sales-supply/quotes` rows add
  `sales_owner_id` / `sales_owner_name` / `sales_owner_active`; the `/s/product-quotes` badge also counts quotes of an inactive owner.
- `npm run demo:users [-- --execute] [--drop-emp-pur]` (scripts/demo-users-cleanup.js): keeps DEMO-PUR / SAL / STO / FIN / MGT / ADM /
  ENG (+ EMP-PUR-01 for the BR-13 maker-checker), moves the extras' open jobs to DEMO-ENG through the API and their released quotes
  to DEMO-SAL (audit `BR04_QUOTE_SALES_REASSIGNED`), then suspends them (inactive, login off, sessions ended, audit
  `EMPLOYEE_SUSPENDED_CLEANUP`). Integration-test logins are removed by `npm run test:clean -- --execute`; every test run creates new
  ones, so run it after a test batch on staging.

**Migration 049 (14 Dec 2026): Purchase hears about a new product-sales enquiry.** Test: `test/enquiry-purchase-alert.e2e-spec.ts`.
`ntf_on_audit` re-created from 048: `BR11_ENQUIRY_REGISTERED` also alerts the PURCHASE role ("New enquiry to quote", "<SE no.> · <customer>",
link `/p/supply/quotes`, dedupe `<key>:PURCHASE`). Nav count `/p/supply/quotes` (sub-tab "Quotes to price", badge in `SupplyTabs`) and the
`/p/supply` pill use `AWAITING_PRICE` in nav-counts.service.ts: enquiry not cancelled, no ISSUED revision, and no quotation or one whose latest
revision is DRAFT. Issuing the quote clears it. The Purchase dashboard shows the same count under Today's priorities.

## 4t. Carry-forward across handoffs (14 Dec 2026, no migration)

Rule: a role continuing an existing record gets every known detail from the parent record + masters; it only enters what its
step adds (prices, photos, decisions, dates). Customer / supplier attributes are read LIVE from the master (never a copy) except
values frozen for legal reasons: an issued invoice keeps its own GSTIN / place of supply / bill-to snapshot. Test:
`test/carry-forward.e2e-spec.ts`. Decisions B-119..B-121.
- `src/common/context/party-context.ts`: `customerContext(db, customerId, companyId)` + `CustomerContext` response class (name, trade
  name, contact, mobile, WhatsApp, email, billing address, GSTIN, state, status, credit days), company-scoped. Reuse it for any new
  detail read that needs the customer card.
- `GET /sales-quotes/:id` adds `customer` (live card) and `enquiry` {number, channel, details, lines[] with item code / name / status,
  requested qty, UoM, desired condition, notes, `priced` = the latest revision has a line for that item}. `GET /sales-orders/:id` adds `customer`.
- Order creation already derived customer / item / description / price from the quote line ids (unchanged).
- UI: kit `CustomerContextCard` / `useCustomerContext` (embedded `customer`, else `GET /customers/:id`). Quote builder: customer card +
  "Enquiry lines" with Price (Add line pre-filled: item, qty, condition, notes); sales order: card; outward: recipient = contact
  person (else name), destination = billing address, editable; warranty case: contact name / phone filled from the picked customer;
  Purchase job overview: contact / phone / GSTIN / address row; repair PO: payment terms from the chosen offer; sales-line sourcing:
  Supplier Master picker (sends `supplier_id`, fills the name, shows contact / GSTIN / terms); new repair quote: lines seeded from
  the job's latest sent material request (REPLACED 31 Dec 2026, §4zf: seeded from the customer's request).
- Not changed (already carried): inward -> job, dispatch (address from the customer), invoice previews, PO -> GRN (outstanding qty),
  BR-12 return lines from the order, BR-13 lines from the GRN. Still searched again (minor): BR-12 / BR-13 drawers open from the list,
  not from the order / GRN page.

## 4u. Engineer running timer (17 Dec 2026, no migration)

`GET /engineer/active-sessions` (ENGINEER only, read-only; `src/modules/purchase-desk/engineer-sessions-desk.controller.ts`): the
caller's ACTIVE / PAUSED BR-03 inspection and BR-07 repair sessions with `active_seconds` / `paused_seconds` summed from the
segment tables by the database up to `server_now`, the open pause reason, job number; running first, then newest. Feeds the UI's
always-visible timer bar (engineer shell), so elapsed time survives reloads and screen changes. Test:
`test/engineer-active-sessions.e2e-spec.ts`.

## 4v. Invoice reminders match the Finance screens — migration 050 (17 Dec 2026)

Tests: `test/br11.e2e-spec.ts` ("050 reminder" + assertions at invoice / second POD / second invoice), `test/flow.e2e-spec.ts`
(BR-08 dispatch + invoice), UI `e2e/notifications.spec.ts` (FINANCE product reminder).
- `br11_order_invoice_pending(order)` = THE "can be invoiced now" rule (un-cancelled line with invoiceable - invoiced > 0, order
  VERIFIED / PART_DELIVERED / DELIVERED, trigger ADVANCE / DISPATCH / DELIVERY, active PRODUCT_SALE GST rate). The Product invoices
  queue's READY / BLOCKED rows, the `/f` nav badge (calls it) and the reminder all agree. `br08_batch_invoice_pending(batch)` = the
  repair equivalent (DISPATCHED batch with a job not CLOSED / CANCELLED and not on a live invoice).
- ONE Finance task alert per ORDER ("Product invoice due", `<customer> · order SO-… (outward SOUT-…)`, link
  `/f/invoices/preview/<order>`, entity `br11_sales_orders`) and per dispatch BATCH ("Repair invoice to raise",
  `<customer> · DC <no.> · <jobs>`, link `/f/repair-invoices/new/<batch>`). The old outward-only "Product invoice may be due" is gone.
- `user_notifications.resolved_at` / `resolved_reason`: `ntf_sync_order_invoice_due` / `ntf_sync_batch_invoice_due` resolve the alert
  (read, reason Invoiced / No longer pending, link moved to the issued invoice) once it is not pending, re-open it if a cancelling credit
  note or a new POD makes it pending again (a newer trigger outward resurfaces it unread). Fired by `trg_ntf_on_audit_invoice_due` on
  the audit actions that change pending-ness, and swept by `ntf_reconcile_invoice_due(company)` from the notification scheduler
  (`POST /notifications/run`), which catches config changes (trigger / GST rate) that have no audit event.
- `ntf_on_audit` re-created from 049 without its two invoice branches. To add another task alert: `ntf_upsert_task` /
  `ntf_resolve_task` with a pending rule shared with the screen's query.

## 4w. Every handoff alerts the next role + nested nav badges — migration 051 (17 Dec 2026)

Tests: `test/handoff-alerts.e2e-spec.ts` (Service / Returns / Warranty handoffs + group = sum of leaves),
`test/enquiry-purchase-alert.e2e-spec.ts` (Sales & Supply), `test/flow.e2e-spec.ts` (BR-05 quote accepted), `test/nav-counts.e2e-spec.ts`;
UI `e2e/notifications.spec.ts` (pill = sum of sub-tabs, mocked nested test).
- **One rule per task type:** `ntf_task_pending(type, entity_table, entity_id, employee)` = "still waiting" (NULL = informational,
  never resolved); `ntf_task_role(company, type, entity)` = the role that does it (configured approvers read from config). The bell
  creates the alert (`ntf_task`, only while pending), `ntf_resolve_stale(company[, employee])` resolves + reads it once the work is
  done (run before `GET /notifications`, `/unread-count`, `/nav-counts`, and by the scheduler; best effort, never breaks a read), and
  the nav badges count the SAME predicate. To add a handoff: a `WHEN` in `ntf_on_audit` (CREATE OR REPLACE from 051; never alias a
  table `r`) + a type in both functions + the type in a nav-counts leaf.
- **BR-05** audits into `br05_audit_events`: `trg_ntf_on_br05_audit` alerts Purchase on a customer response (ACCEPTED / PARTIAL ->
  "authorise the job" `/p/jobs/<job>/authorisation`; COUNTER_OFFER / TECHNICAL_QUERY -> `/p/quotes/<quote>`).
- **Handoffs covered** (title + record number + customer / supplier; link = the exact page): job created -> assign; assigned ->
  engineer; inspection submitted -> review; returned / accepted -> engineer; MR + change request -> `/p/requests?mr=&job=`; quote
  released -> Sales person; customer response -> Purchase; PO created -> release; PO acknowledged / shipped -> Stores receive; GRN ->
  Stores QC; GRN posted -> Purchase issue parts (job) / reserve (sales order); parts issued -> engineer ack; parts returned -> verify;
  2nd+ test FAIL -> Purchase review; handoff -> dispatch release; released -> dispatch; dispatch -> invoice (050); invoice issued ->
  Finance collect payment. Sales & Supply: enquiry -> `/p/supply/quotes?enquiry=`; quote issued -> Sales owner; authorisation recorded
  -> verify; verified -> Purchase reserve / source + Sales info; payment terms with advance -> `/f/advances?order=`; advance confirmed
  -> Purchase; change request -> Purchase. BR-12: registered -> RMA approver; approved -> Purchase receive + Sales info; rejected ->
  Sales tell customer; receipt verified -> engineers per quarantined line; inspected -> disposition; CREDIT / REFUND -> Finance; credit
  note issued -> refund; any disposition -> Sales outcome; advance replacement / custody exception -> configured approver. BR-13:
  registered -> authority + engineer opinion (WARRANTY_DEFECT lines); approved -> ship + remedy; handed over -> acknowledgement;
  ack -> remedy; dispute -> resolve; money remedy -> AP officer registers the supplier invoice + Purchase AP request (+ write-off
  approver for PARTIAL_SETTLEMENT); invoice registered -> AP request; AP requested -> `/f/supplier-ap?request=`; AP posted / complete
  -> close. BR-09: registered -> Purchase review + Sales registrant acknowledge; repeat job linked / assigned -> engineer assessment;
  assessed -> claim decider; decided -> goodwill / refund-replacement approver + Sales resolution; review approved -> Finance CN;
  hold / resume -> Sales info; CN fulfilled / declined -> Purchase info.
- **Nested badges:** `GET /notifications/nav-counts` = `{ unread, tabs, groups }`. `tabs` = one LEAF per sub-tab route with its
  `parent` pill (e.g. `/p/supply/orders` -> `/p/supply`, `/p/stock/customers` -> `/p/stock`, `/p/returns/supplier` -> `/p/returns`,
  `/f/warranty/credit-requests` -> `/f/warranty`); `groups` = per pill, the sum of its leaves (nothing counted twice). `nav-seen` takes a
  leaf key. All leaves are one SQL round trip. `/f/receipts` now counts every unpaid invoice (was: overdue only). UI: pills read
  `groups`, the kit `TabLink` shows its own leaf badge, the shell marks the longest leaf route under the active pill seen; the engineer
  bottom tabs badge My jobs / Returns / Warranty.
- Fixed on the way: the Purchase `/p/returns` badge filtered BR-12 status `REQUESTED` (never used; cases are `REGISTERED`), so it never
  counted; Admin's customer-approval link pointed at `/a/masters/customers` (no route) -> `/a/masters`.

**Skipped on purpose (flagged):** Sales recording a customer response (Sales itself does the next step), reservation confirmed / failed
(same Purchase user, synchronous), GRN received -> verify (Stores does both), POD -> Finance (invoicing is at dispatch, 050), PO released
-> Stores (nothing to receive until the supplier acknowledges; external notice kept), BR-13 replacement GRN -> Stores (no Stores screen
for supplier-return replacement GRNs yet). Informational alerts (decided / on hold / resumed / CN fulfilled) carry no badge.

## 4x. Send a repair job to an external vendor (outsourcing) — migration 052, src/modules/outsourcing (20 Dec 2026)

When in-house workload is exceeded PURCHASE sends a job to an external vendor; there is NO External Coordinator role or panel.
MANAGEMENT reads without money. Tests: `test/outsourcing.e2e-spec.ts`. Decisions B-122..B-129.
- **Vendor** = an ACTIVE `fdn_suppliers` row with `is_service_subcontractor` (052; set on create or
  `POST /suppliers/:id/service-subcontractor`, PURCHASE, audit `MDM_SUPPLIER_SUBCONTRACTOR_SET`; `GET /suppliers?service_subcontractor=true`).
- **`br02_job_outsourcings`**: PLANNED -> SENT -> IN_PROGRESS -> RECEIVED_BACK (CANCELLED only from PLANNED); one live send-out per
  job; vendor / reason / expected return date / agreed cost immutable; guard trigger = Purchase only + legal transitions.
  `br02_job_outsource_blocker(job)` says why a job can't be sent (on hold, closed, dispatch-released, invoiced, open session / test run).
- **Ship** (`br02_outsource_ship`): job-work delivery challan to the vendor on the SAME BR-08 DC series (`br08_next_doc_number 'DC'`;
  consignor / consignee / line snapshots stored on the row, print `/print/vendor-challan/:id`), status SENT, job -> new status
  **OUTSOURCED** (`previous_job_status` kept). **Receive back** (`br02_outsource_receive`) -> RECEIVED_BACK, job -> previous status.
  Only these two functions move a job into / out of OUTSOURCED (tx flag `jms.job_outsource`, `br02_guard_job_status`). While
  OUTSOURCED: no hold / cancel / reassign, and `br02_job_work_blocker` refuses inspection / repair sessions, test runs, material issue.
- **Normal flow after the receipt:** `br07_guard_repair_report_version` (re-created) accepts a RECEIVED_BACK send-out instead of a
  completed in-house repair session; then test -> handoff -> dispatch release -> dispatch -> invoice unchanged.
- **Cost:** `br02_job_external_cost_paise(job)` = per shipped send-out, the vendor invoice amount (recorded once,
  `POST /outsourcings/:id/vendor-invoice`) else the agreed cost. In `GET /jobs/:id/cost` (PURCHASE: PO cost + external cost, provisional
  margin) and BR-10 JOB_PROFITABILITY (`external_vendor_cost_paise`, subtracted from the provisional margin).
- API: `POST /jobs/:id/outsourcing`, `GET /jobs/:id/outsourcing`, `GET /outsourcings` (register: status csv, overdue, search,
  counts_by_status incl. OVERDUE), `GET /outsourcings/:id`, `POST /outsourcings/:id/ship|in-progress|receive|vendor-invoice|cancel`.
  Audit `BR02_OUTSOURCE_*` (entity `br02_job_outsourcings`, after_state.job_id) + `job_status_history` rows.
- **Alerts / badges:** own trigger `trg_ntf_on_outsource_audit` (ntf_on_audit untouched). 052 WRAPS the 051 task rules:
  `ntf_task_pending` / `ntf_task_role` were renamed `*_051`; the new functions handle OUTSOURCE_TO_SHIP / OUTSOURCE_AT_VENDOR /
  OUTSOURCE_COST_TO_RECORD (Purchase, link `/p/jobs/<job>/outsourcing`), OUTSOURCE_RETURNED (engineer, `/jobs/<job>`, until a test run
  starts) and JOB_TO_ASSIGN (false while OUTSOURCED), else delegate. To change a 051 rule, CREATE OR REPLACE `ntf_task_pending_051`.
  Leaf `/p/outsourced` (its own pill); engineer `/jobs` leaf includes OUTSOURCE_RETURNED.
- `GET /jobs/:id/outsourcing` also returns `authorised` (current BR-05 authorisation AUTHORISED, same rule as job progress). The
  UI offers "Send to external vendor" only then; the server does NOT refuse an earlier send-out (B-130).
- UI placement (product owner, 21 Dec 2026): job page header action ("Send to external vendor" / "External vendor · <stage>") +
  an "External vendor" card on the Repair & test tab; Purchase top-nav pill **Outsourced** (`/p/outsourced`, after Dispatch:
  register, next-step button per row, detail drawer `?id=`); `/mg/jobs/outsourced` read-only (no money); supplier "Service
  subcontractor" flag (Stock › Suppliers). Alert links `/p/jobs/<job>/outsourcing` redirect to the Repair & test tab.

## 4y. Client-demo feedback: buy-to-order sourcing, new parts, external engineers — migrations 053/054/055, src/modules/sales-sourcing (23 Dec 2026)

Tests: `test/buy-to-order.e2e-spec.ts` (A1 / B1-B5 / A2 / C1 / C2), `test/enquiry-purchase-alert.e2e-spec.ts` + `test/nav-counts.e2e-spec.ts`
(enquiries leaf). Decisions B-131..B-139. All sourcing routes are PURCHASE only (supplier cost never reaches Sales).
- **A1 new parts:** `br11_enquiry_lines.part_number` / `manufacturer`; `item_id` may stay NULL (Sales types the part). Purchase links it once:
  `POST /enquiry-lines/:id/formalise {item_id}` -> `br11_enquiry_line_items` (append-only, Purchase, only for an item_id-NULL line; audit
  `BR11_ENQUIRY_LINE_FORMALISED`). `br11_enquiry_line_item(line)` = typed item else linked item. Only Purchase creates Item Master items.
- **B1 supplier enquiry = BR-04 RFQ reused:** `POST /sales-enquiries/:id/supplier-rfq {supplier_ids[]}` creates ONE `br04_rfqs` per enquiry
  (`br11_enquiry_rfqs`), adds the linked lines (`br11_enquiry_rfq_lines`; bridge via `br03_item_catalog_bridge.br01_item_id`) and invites ACTIVE
  `fdn_suppliers` (trigger `trg_br11_sales_rfq_invite`: Supplier Master only, no duplicates); re-callable to add suppliers / lines. Not emailed.
  Sales RFQs are excluded from `GET /rfqs` and the `/p/sourcing` badge.
- **B2 quotes:** recorded with the existing `POST /rfqs/:id/offers` + `/offer-lines/:id/mark-validity`. View `br11_v_sales_rfq_offers`: latest
  RECEIVED header per invite, newest version; `unit_cost_paise` = landed cost / qty x 100; `eligible` = INR and not NONCOMPLIANT;
  `price_rank` per enquiry line (cost, then delivery days). `is_lowest` = rank 1.
- **B3 margin:** `POST /sales-quote-revisions/:id/costed-lines {lines[{enquiry_line_id, offer_line_id?, margin_kind PERCENT|AMOUNT, margin_percent |
  margin_amount_paise, not_lowest_reason?}]}` (DRAFT revision; offer defaults to the lowest eligible). Inserts the `br11_quote_lines` row priced by
  `br11_costed_price()` + a `br11_quote_line_costings` row whose trigger re-derives supplier / cost / lowest and refuses a price that is not cost +
  margin, a non-lowest pick without a reason, a non-compliant offer; immutable (deleted with the draft line). Manual lines still allowed.
- **B5 acceptance gate:** `br11_order_customer_accepted(order)` = newest `br11_customer_quote_responses` row on the SO's quote revision is ACCEPTED /
  PART_ACCEPTED. `trg_br11_sourcing_accepted` (sales sourcing authorisation) and `trg_br11_sales_po_accepted` (SALES_ORDER PO) refuse before it.
  `GET /sales-orders/:id` adds `customer_accepted`; `GET /sales-orders/:id/sourcing-plan` pre-fills supplier / cost / rank per SO line.
- Reads: `GET /sales-sourcing/enquiries` (stage NEW_PARTS / TO_SEND / AWAITING_QUOTES / READY_TO_PRICE / PRICING / QUOTED / CANCELLED, overdue = 48 h,
  `counts_by_stage`), `GET /sales-sourcing/enquiries/:id` (lines + ranked offers, RFQ invites, quotes + costings).
- **A2 reminder:** `ntf_run_enquiry_reminders(company)` (called by the notification scheduler / `POST /notifications/run`): enquiry still pending
  ENQUIRY_TO_QUOTE 2+ days after registration -> task `ENQUIRY_UNQUOTED` to PURCHASE, dedupe per day, link `/p/supply/enquiries/<id>`, resolved
  by the shared pending rule. Nav: leaf `/p/supply/enquiries` (no quotation yet) + `/p/supply/quotes` (quotation started, not issued).
  Migration 060 (30 Dec 2026): it returns only the alerts it ADDED (053 counted every pending enquiry, so a second run reported adds).
- **C1 external engineers:** `br02_external_engineers` (`XENG-<CODE>-0001`, mobile unique per company, vendor = ACTIVE service subcontractor;
  PURCHASE writes, MANAGEMENT reads; audit `BR02_EXTERNAL_ENGINEER_*`): `GET|POST /external-engineers`, `GET|PATCH /external-engineers/:id`.
  Assigning one = `POST /jobs/:id/outsourcing {external_engineer_id, reason, expected_return_date, agreed_cost_paise}` (vendor = the engineer's;
  `br02_job_outsourcings.external_engineer_id`, immutable). `JOB_TO_ASSIGN` is not pending while a live send-out exists.
- **C2:** `trg_ntf_on_053_audit` on `BR03_INSPECTION_VERSION_SUBMITTED` -> every active SALES user, `INSPECTION_SUBMITTED_INFO` (informational,
  no badge), link `/s/jobs/<job>` (read-only Sales job page; `GET /jobs/:id` + `/inspection-report` are already open to any role).
- Task wrappers: 053 renamed `ntf_task_pending` / `ntf_task_role` to `*_052` and wraps them (pattern of 052). 054 fixes the RFQ-line guard's
  bridge column; 055 adds the composite unique Prisma needs on `br11_enquiry_rfqs`.

## 4z. Guided workflow: "Next step" on every record + dashboard task inboxes (29 Dec 2026, no migration), src/modules/next-step

UX pass (product owner): every record shows what to do next, who does it, one button, and (if blocked) the plain reason + the fix.
Tests: `test/br11.e2e-spec.ts` (next-step assertions at every stage enquiry -> closure); UI `e2e/next-step.spec.ts`.
- `GET /next-step/:kind/:id` (kinds `SALES_ENQUIRY | SALES_QUOTE | SALES_ORDER | JOB | RETURN_CASE | SUPPLIER_RETURN | SUPPORT_CASE`;
  roles per kind = the record's own detail read, `KIND_ROLES` in next-step.service.ts; company from the token, other company 403,
  unknown 404, bad kind / id 400). READ ONLY transaction. Response: `title` / `detail` (headline), `primary` (first open step),
  `also[]` (other steps open at the same time, often another role), `steps[]` (stepper: done / current / pending / blocked /
  skipped), `done`, `continues_at` (e.g. quote -> its order, per-role hrefs). A task = `key` (stable action key), `role`, `label`,
  `href` (the doing role's screen), `viewer_can_act`, `blocker` {reason, fix, fix_role, fix_key, fix_label, fix_href, viewer_can_fix}.
- **Rules are never new:** each step mirrors the DB guard that would refuse the action (cited in sales-next-step.ts):
  `br11_assert_advance_cleared` (terms / advance), `br11_order_customer_accepted` (053 sourcing gate), `fdn_allocatable`,
  `br11_order_invoice_pending` + the Finance invoice queue's blocked reason (re-used via `SalesSupplyDeskService.invoiceQueue`),
  closure flags of `br11_guard_closure_review`, quote validity / latest-revision rule (BR-11 decision 8).
- Sales order order of steps: authorisation (Sales) -> verify (Purchase) -> payment terms (Purchase, "Record payment terms to
  continue", only when the company advance policy is not NONE) -> advance (Finance) -> reserve (stock available) / raise PO /
  release / acknowledge PO (Purchase) / receive PO (Stores) / buy from a supplier (blocked until the customer's acceptance is
  recorded: fix = Sales) -> outward -> POD -> invoice (Finance; blocked reasons -> admin / Purchase / Finance fix) -> payment
  (Finance) -> close (Purchase; payment-policy blockers). Pending change requests are an `also` task.
- To add a kind: a `<flow>-next-step.ts` returning `respond(...)` with `task()` / `stages()` from next-step.types.ts, a case in
  NextStepService, roles in KIND_ROLES; the UI card needs no change (bind page drawers by `key`).
- UI: kit `NextStepCard kind id actions={{ KEY: () => openDrawer() }}` (an unbound key on the same page scrolls to the section
  marked `data-step-anchor="KEY"`; otherwise the button links to `href`; refetches after every save). `TaskInbox` on every landing
  page = `GET /notifications/nav-counts` leaves with pending > 0, grouped by pill, each row links to its sub-tab (same source as the
  badges, so a task with a badge always shows on the dashboard).
- Order verify chains straight into the payment-terms drawer when terms are needed (no failing later at reserve / source); the terms
  drawer shows the order value + the quote's terms and can reuse the customer PO already attached as the terms evidence. Product
  invoices gained "Record payment" (balance pre-filled).
- DbErrorFilter also turns unique (409) / foreign-key / too-long / bad-uuid / number errors into plain sentences (no generic text).

- **JOB kind (Service / Repair, 29 Dec 2026)** (`job-next-step.ts`, one read of the job + every BR-02..BR-08 row it needs in one SQL
  round trip): assign -> custody (only the assigned engineer can act: `task(viewer, {only_employee_id})`) -> inspection timer (047 gate)
  -> submit / review / revise report -> MR (engineer) -> Purchase processes it / change requests -> stock check -> RFQ -> supplier quotes ->
  quote -> release -> send (only the assigned Sales person; take-over when the assignee is inactive) -> response -> authority / allocation
  / authorise (expired quote = blocked, fix revise) -> recheck + release -> reserve, or PO release / ack / Stores receive + post -> issue ->
  engineer ack -> repair (`br07_repair_start_blocker` mapped to a fix) -> report -> test (2nd+ fail -> Purchase review) -> handoff ->
  dispatch release -> batch / dispatch -> invoice (Finance; blocked reasons in `br08_build_invoice` order: not authorised, company profile,
  customer / equipment model not APPROVED) -> payment -> CLOSED. Side steps: hold -> resume, external vendor (ship / receive back),
  waiver (Sales, NFF / not repairable), send to vendor (EXTERNAL_REPAIR_REQUIRED). Parts count as covered when reserved OR already issued.
  Tests: `test/flow.e2e-spec.ts` (assertions at each stage). UI: card above every Purchase / Management job tab, engineer job page,
  Sales job + repair quote pages, repair invoice page. Card links carry `?step=KEY`; the target screen's `useStepFocus(actions)` opens the
  bound drawer (assign, start quote, create RFQ, record response / payment) or scrolls to `data-step-anchor` (kit `TabCard` /
  `SectionCard` / Sales `Card` take `anchor`). Decisions B-143 (labour-only repair before authorisation), B-144 (return unrepaired).

- **Returns + Warranty kinds (29 Dec 2026)** (`case-next-step.ts`): built on the case page's OWN detail read (`Br12Service` /
  `Br13Service` / `Br09Service.getCase`, exported for NextStepModule), so the card can't disagree with the screen; rules mirror the 051
  pending predicates + the closure-blocker functions. RETURN_CASE: decide (configured RMA role, maker-checker: the registrant waits) ->
  receive -> verify (photo gate shown up front) -> engineer inspection (`/jobs/returns`) -> disposition -> handoffs (Finance credit note /
  refund, replacement outward, repair link) -> Sales outcome message -> close; side approvals (advance replacement, cross-company custody)
  are listed AFTER the main flow so a blocked one never hides it. SUPPLIER_RETURN: decide (photos, then engineer opinion, then role /
  maker-checker, each as the blocker with its fixer) -> outward -> handover -> supplier ack -> disputes -> remedy -> supplier invoice (AP
  officer) / write-off approval / formal claim (Supplier Master gate) / AP request / Finance posting -> replacement GRN (Stores, no screen:
  B-145) -> supplier communication -> close. SUPPORT_CASE: match -> start review -> link returned unit -> engineer assessment (only the
  repeat job's current engineer; no engineer = blocked, Purchase assigns) -> claim (configured role) -> goodwill / refund-replacement review
  -> Finance credit note -> Sales resolution -> repair + dispatch the returned unit (continues_at = that JOB) -> close; Sales'
  acknowledgement runs alongside. Unset authorities are blocked with the fix "a system admin assigns the role in Settings › Authorisers".
  Tests: `test/br12.e2e-spec.ts`, `test/br13.e2e-spec.ts`, `test/flow.e2e-spec.ts` (BR-09 block). UI: card on `/p|/s|/f/returns/:id`,
  `/p/returns/supplier/:id`, `/f/supplier-ap/returns/:id`, `/p|/s|/f/warranty/:id` with the page drawers bound by key.

- **Missing HSN raised early (29 Dec 2026, no migration)** (`src/common/item-hsn.ts` = ONE rule, shared): an item a product invoice
  would refuse (no `^[0-9]{4,8}$` `hsn_tax` and no fallback HSN on the active PRODUCT_SALE rate row, `br08_build_sales_invoice`) is
  flagged wherever it appears instead of only at the invoice: `item_hsn_missing` on `GET /sales-orders/:id` and `/sales-quotes/:id`
  lines, `hsn_tax` / `hsn_valid` on `GET /stock/items`, `GET /masters/items-hsn?needed_for_sales=true` (+ `open_sales`, `hsn_needed`,
  `open_sales_missing_hsn`; company from the token), Finance nav leaf `/f/masters` "Items on open sales missing an HSN code" (open
  sale = live order line still to invoice, or the latest DRAFT / ISSUED revision of a quote with no live order), and a parallel
  FINANCE step `SET_ITEM_HSN` on the SALES_QUOTE / SALES_ORDER next step. On the order's RAISE_INVOICE step the missing HSN of a line
  invoiceable NOW is the blocker (`br11_order_invoice_pending` alone ignores HSN). Repair invoices never read item HSN (SAC by quote
  line type). Not a hard block before invoicing: B-146. Tests: `test/br11.e2e-spec.ts` (quote stage + invoice queue test), UI
  `e2e/next-step.spec.ts` "Missing HSN code".

- **Pre-flight: no surprise refusal at the last step (29 Dec 2026, no migration).** Every final action's blocker is predicted from the
  SAME rule the server enforces, shown on the Next-step card AND on / next to the button before the click.
  - Shared rules in `src/common/preflight/`: `sales-po.ts` (`salesPoPreflight`: a line already on a live PO, sourcing not APPROVED,
    order not VERIFIED / PART_DELIVERED, customer acceptance (053), no approved catalogue bridge) is used by `GET
    /sales-orders/:id/sourcing-authorisations` (`raise_po_blocker`, `blocker_kind`, `po_id` / `po_number` / `po_status`), the RAISE_PO
    step and `POST /sales-orders/:id/purchase-orders` (refuses with the same sentence; was a duplicate-key error).
    `repair-invoice-terms.ts` (`repairInvoiceTerms`: revision freight / fee, no lines, allocation ≠ quote line total = partial
    acceptance, B-147) is used by `GET /jobs/:id/order-allocations` (`quote_total_pre_tax`, `invoice_blocker(_kind)`) and the JOB
    next step (VERIFY_ALLOCATION / AUTHORISE_JOB `warning`, RESOLVE_INVOICE_TERMS task, INVOICE stage `blocked`). `GET
    /jobs/:id/quote-responses` adds `quote_total_pre_tax`.
  - `NextStepTask.warning` (heads-up that does not block the step, e.g. "this invoice will be refused later"); `stages()` rows take
    `blocked`. UI: `NextStepCard` renders it; `useStepBlocker(kind, id, key)` (src/api/nextStep.ts) gives a page the blocker of a step
    for its button (Close order, Issue revision).
  - Other gaps closed: sales invoice step uses the Finance queue's blocked reason in both branches; closure needs invoiced = due
    (accepted − short-closed, 039) (B-148); no POD offered on a short-closed line; Confirm advance needs a receipt with room
    (br11_guard_payment_condition arithmetic); outward dispatch lists unpicked / unphotographed lines and stock no longer on hand;
    quote issue mirrors the issue guard (customer, items, validity vs `br08_local_today`); repair reserve vs the release's recheck
    and its snapshot cap; repair PO needs a compliant offer; issue parts needs an ACTIVE ledger reservation + stock on hand; an
    open repair session comes before test / handoff; allocation against a superseded / expired revision; GSTIN without state; return
    refund cap (031) and replacement stock; BR-13 pack / photo before handover. `GET /jobs/:id` adds `cancel_blocker`
    (br02_job_cancel_blocker); `GET /sales-orders/:id` lines add `allocatable_qty`; authorise expiry is a SQL date compare (was a
    JS local-midnight compare that refused a quote on its last valid day).
  - Ledger codes become sentences (`inventory.service.ts` mapErr: INSUFFICIENT_STOCK 409 "Not enough free stock…", item not approved,
    other company, quantity). UI `plainFailure`: the generic "tell your System Admin" text is for 5xx only; a 4xx without a
    usable message gets a specific sentence (409 = changed / done already, DB rule texts, else "refused because the record changed
    or a required detail is missing").
  - Tests: `test/buy-to-order.e2e-spec.ts` (acceptance withdrawn + PO already raised), `test/br11.e2e-spec.ts`, `test/flow.e2e-spec.ts`
    (₹250 of ₹900 allocation -> warnings -> blocked job -> fixed by a full allocation), UI `e2e/next-step.spec.ts` "Pre-flight".
    Decisions B-147..B-150.

## 4za. Reference numbers carry forward — migration 057 (29 Dec 2026), src/common/context/reference-fields.ts

Rule: a customer PO / DC no., a supplier reference and a part number are entered ONCE at their source step and READ LIVE everywhere
else (a correction shows at once); downstream screens show them read-only with their source, never ask again. 057 adds READ
functions only (no table, no copy). Exception: an issued invoice keeps its frozen `customer_order_refs` snapshot (legal, §4t).
Tests: `test/buy-to-order.e2e-spec.ts` "R1" (enter at source -> every later role sees it -> correction propagates),
`test/flow.e2e-spec.ts` (supplier ref on Stores / Purchase / Management PO + GRN; customer DC / order on challan, batch, job,
invoice preview; line part numbers); UI `e2e/references.spec.ts`. Decisions B-151..B-155.
- **Sources:** customer DC = `inward_receipts.customer_dc_number`; repair customer PO = `br05_customer_orders` (current authorisation
  allocation, else newest); sales customer PO = `br11_sales_orders.customer_order_reference`, else the newest CUSTOMER_PO
  authorisation event (`br11_order_customer_ref`); supplier reference = latest non-blank `br06_po_acknowledgements.supplier_reference`
  + supplier quote numbers of the PO's source offers (`br06_po_supplier_refs`); part number = `ref_item_part_number(item)` (Item
  Master, `fdn_item_manufacturer_parts`) and the line functions `br11_quote_line_part_number`, `br11_order_line_part_number`,
  `br04_offer_line_part_number`, `br04_quote_line_part_number`, `br06_po_line_part_number`, `br08_invoice_line_part_number`
  (each returns part_number + `part_source` QUOTE / ENQUIRY / SUPPLIER_QUOTE / ENGINEER_REQUEST / ITEM_MASTER). Precedence:
  sales = quote line > enquiry line > Item Master; repair = supplier offer > engineer MR preferred part > Item Master (B-151).
- **Item Master part number writer (new):** `POST /masters/items` and `PATCH /masters/items/:id` take `part_number` + `manufacturer`
  (manufacturer required with a part number; null part removes it; same maker + part on another item = 409; FINANCE refused,
  HSN only). Audit in `FDN_ITEM_CREATED` / `FDN_ITEM_UPDATED`. `GET /stock/items(/:id)` return `part_number` / `manufacturer`
  (search matches it).
- **Reads that gained fields:** sales quote / order / outward lines (`part_number`, `part_source`), order `customer_reference` +
  `customer_reference_source`, outward `orders[]` with `customer_reference`; invoice preview / detail lines (part) +
  `customer_dc_refs`; challan `customer_refs`; dispatch batch jobs + ready jobs + `GET /jobs/:id` (`customer_dc_number`,
  `customer_order_ref`, `customer_order_type`); Stores receivable POs / PO detail / GRNs, Purchase + Management PO list / detail
  (`supplier_reference`, `supplier_quote_refs`, line part); BR-13 supplier invoices + AP inbox (`po_supplier_reference`,
  `po_supplier_quote_refs`, AP inbox `po_number`); RFQ lines (`requested_part_number` / `_manufacturer` / `_part_source`).
- **UI pre-fills (no re-entry):** order evidence drawer reuses the order's customer PO (read-only); quote line drawer fills part /
  make from the enquiry line; RFQ supplier-offer drawer fills part / make from the requested part. Kit: `src/ui/references.tsx`
  (`PartNo`, `SupplierRefsCell`, `supplierRefLine`, `customerRefsLine`). Prints: GRN, PO, delivery challan, sales challan, invoice.

## 4zb. Mandatory upfront (29 Dec 2026, no migration)

Rule: a value a later step refuses without is REQUIRED at the step that enters it when the same role owns it; a value owned by
another role / the customer keeps the early flag + task + Next-step blocker (never forced on the wrong role). Catalogue +
reasons: `MANDATORY_FIELDS.md` "Mandatory upfront". Decisions B-156 / B-157.
- `POST /sales-orders/:id/verify` takes `payment_terms` (PaymentTermsDto): required unless terms exist or `advance_policy` = NONE;
  sent when terms exist = 400. `POST /sales-orders/:id/payment-terms` (legacy orders) = 409 when terms exist.
- `POST /sales-outward-lines/:id/pick` + `POST /supplier-outward-lines/:id/pack` take `packing_photo_uri` / `_name` (required unless
  the line already has one; saved in the same tx). BR-12 receipt lines take `photos[]` (≥ 1, saved as RECEIPT_PHOTO evidence);
  BR-13 register lines take `defect_photos[]` (≥ 1 per physical line, saved as DEFECT_PHOTO).
- Quote validity (`src/common/preflight/quote-validity.ts` `assertValidityNotPast`, vs `br08_local_today`): BR-04 create / revise,
  BR-11 quotation + revision.

## 4zc. Repair RFQ "Send to supplier" = the sales buy-to-order pattern — migration 058 (29 Dec 2026)

One pattern for asking suppliers for a quotation (repair BR-04 RFQ and sales enquiry RFQ). Tests: `test/flow.e2e-spec.ts` (BR-04
"RFQ Send to supplier (058)" -> offer by hand -> quote -> release to Sales), `test/mandatory-service-repair.e2e-spec.ts`; UI
`e2e/rfq-send.spec.ts`. Decisions B-158 / B-159.
- **058:** `br11_guard_sales_rfq_invite` now applies to EVERY new `br04_rfq_supplier_invites` row: an ACTIVE Supplier Master
  supplier, once per RFQ (pre-058 free-typed invitations untouched). Seeds UNAPPROVED `RFQ_QUOTE_REQUEST` EMAIL / WHATSAPP templates.
- `POST /rfqs/:id/supplier-invites {supplier_ids[], channel EMAIL|WHATSAPP}` (PURCHASE; was a typed name + contact): invites the new
  suppliers (status SENT, DRAFT RFQ -> SENT), then `NotificationsService.logSupplierQuoteRequests` writes one `notification_outbox`
  row per supplier (event RFQ_QUOTE_REQUEST, recipient SUPPLIER, entity `br04_rfqs`; SUPPRESSED while messages are off) + audit
  `NTF_RFQ_QUOTE_REQUESTED`. Returns `{ rfq_number, invites, requests[{ status, will_send, blockers }] }`. Nothing is sent from
  here (same as send-document); Purchase records the quotation with the existing `POST /rfqs/:id/offers`.
- `POST /sales-enquiries/:id/supplier-rfq` takes the same `channel` and logs the same requests (re-asks everyone when new lines
  were added); response adds `requests`.
- Reads: `GET /rfqs/:id` invites + `GET /sales-sourcing/enquiries/:id` invites carry `quote_request` (latest outbox row: channel,
  status, requested at / by, count) via `src/common/context/rfq-quote-requests.ts`. JOB next step `SEND_RFQ` ("Send to supplier",
  same key as the sales enquiry) while the job's RFQ is a DRAFT with no supplier.
- UI kit `src/ui/supplierSend.tsx` (SupplierMasterPicker, SendChannel, SendHowItWorks, QuoteRequestLine "Sent to <supplier> ·
  Email · <time> · logged", sentSummary) used by the RFQ "Send to supplier" drawer and the sales enquiry drawer.
- Test fixtures: `masterSupplier()` in test/helpers.ts; demo seeds pick Supplier Master suppliers.

## 4zd. List sort on every list (30 Dec 2026, no migration), src/common/list-sort.ts

Every list endpoint takes `sort` = `updated_desc` (DEFAULT, newest first) | `updated_asc` | `priority_desc` | `priority_asc`, applied in SQL
BEFORE LIMIT / OFFSET (never a client sort of one page). Tests: `test/list-sort.e2e-spec.ts` (inward receipts + jobs walked 2 per page:
default, newest, oldest, priority; activity on an older job moves it up; priority on a no-priority list = 400). Decisions B-162 / B-163 (DECIDED 30 Dec 2026: newest first everywhere, last activity as built).
- One rule: `@SortParam({ priority? })` on the query DTO + `listOrder(q.sort, { at, id, priority? })` in the ORDER BY. Tie-break is always
  (priority) -> activity (newest first inside a priority) -> id, so pages never repeat or skip a row. Paged inner + outer queries use
  `sortColumns` / `outerSort` / `stripSort` (purchase-desk `page()` does it). `priorityRank` = CRITICAL 3 > URGENT 2 > NORMAL 1.
- Priority only where the ROW entity has a priority column: inward receipts, jobs (Purchase / Management jobs, dispatch ready jobs, engineer
  My jobs), material requests (Purchase Requests), warranty support cases (+ the engineer assessment worklist, rows of a case). Elsewhere
  `priority_*` = 400 "This list has no priority, so it can't be sorted by priority." and the UI hides those options.
- "Last activity" (`at`): `updated_at` exists on few tables (receipts, customers, suppliers, items, assemblies, credentials, external engineers),
  so each list uses GREATEST of the row's own lifecycle timestamps (created / sent / released / acknowledged / shipped / issued / cancelled /
  decided / closed …), e.g. jobs = job + current assignment timestamps + audit rows about the job (the same value as `last_activity_at`, now
  returned on jobs, invoice register, support cases and engineer assessments). Notifications sort by arrival (`created_at`): reading /
  resolving one does not move it.
- Covered: every paged list (purchase desk, PO register + Management PO, MR inbox, stock journal / items / assemblies, external engineers,
  outsourcings, customers, suppliers, equipment models, items-hsn, BR-12 / BR-13 lists + supplier invoices + AP inbox, dispatch ready / batches,
  repair invoice queue, invoice register, payments, support cases / CN requests / customer jobs / repeat candidates / engineer assessments,
  sales sourcing, Sales & Supply enquiries / quotes / orders / outwards / invoice queue, Sales quotes, Stores receivable POs / GRNs /
  quarantine, my-jobs, engineer returns, notifications, outbox, admin users, warranty terms, BR-10 role bindings / report grants / pending
  approvals, raw `GET /invoices`). Not sorted: lookups / pickers (alphabetical), `/mis/catalogue`, `/mis/my-access`, `/mis/reports/:code`
  (report-defined rows, no row activity), raw `GET /sales-enquiries`, `/support-cases` (no list screen).
- UI: kit `SortMenu` (`src/ui/desktop/SortMenu.tsx`) + `useSortControl(listKey, { priority, onChange })` (`listSort.tsx`): "Sort: Newest first /
  Oldest first / Priority: High → Low / Low → High", last item (top-right) of the list toolbar, remembered per user + list in localStorage
  (`bt.sort.<employee>.<listKey>`), changing it returns to page 1 and refetches. Client re-sorts were removed (engineer My jobs, Sales responses).

## 4ze. Date bounds on every date (30 Dec 2026, no migration), src/common/validation/date-bounds.ts

Rule (product owner): a PLAN date can't be in the past, a RECORD date can't be in the future, a date that is not clearly a plan
is a record. Enforced in the DTO (`@NotPast('<Label>')` / `@NotFuture('<Label>')`, message "<Label> can't be in the past / future."
or "… must be a valid date.") AND in the UI picker. Today / now = India time (`businessToday`); date-only values compare as dates,
timestamps against now with 5 min slack; a timestamp with no zone (datetime-local) is read as India time. Empty = the field's own
required / optional rule. Test: `test/date-bounds.e2e-spec.ts`. Decision B-164 (judged classifications).
- **Plans (@NotPast):** holiday date (calendar + admin settings), MR `required_by_date`, RFQ line `desired_delivery_by`, supplier offer
  `validity_until`, PO ack `expected_delivery_date`, shipment `expected_arrival_date`, outsourcing `expected_return_date`, inventory
  reservation `expires_at`. Customer quote valid-until keeps `assertValidityNotPast` (company calendar date, 4zb).
- **Records (@NotFuture):** inward `receipt_at` + `dc_date`, supplier offer `quote_date`, BR-05 `customer_email_received_at`, sales
  sourcing `md_approved_at`, BR-08 POD `received_at` + payment `received_on`, BR-09 evidence `received_at`, BR-11 authorisation
  `received_at` + tracking `occurred_at` + POD `delivered_at`, BR-12 replacement `delivered_at` + refund `refunded_on`, BR-13
  `acknowledged_on` + supplier invoice `invoice_date` + AP `posted_on` + communication `sent_at`, outsourcing vendor `invoice_date`.
- **Not bounded (searches, not entries):** stock journal `from` / `to`, Sales quotes `valid_until_before`, receipts `month`,
  calendar working-time `from`.
- New input date field: add one of the two decorators (default `@NotFuture`). UI: kit `DateField` takes `bound` = 'past' (DEFAULT,
  max today / now) | 'future' (min today / now) | 'none', merged with any screen `min` / `max`, and shows the plain error for a typed
  out-of-range value (`src/ui/dateBounds.ts`: `todayIst`, `nowIstMinute`, `dateLimits`). Raw date inputs set `min` / `max` from it.

## 4zf. Client feedback 31 Dec 2026 — customer-scope repair quote, fixed service SAC, external engineer work (migrations 061 / 062)

Tests: `test/external-engineer-work.e2e-spec.ts` (all three), `test/flow.e2e-spec.ts` (BR-07 handoff -> INTERNAL work count),
`test/admin-settings.e2e-spec.ts` + `test/mandatory-admin.e2e-spec.ts` (SAC); UI `e2e/client-feedback-dec31.spec.ts`. Decisions B-8
(decided), B-165..B-167.
- **Customer-scope quote:** the customer quote presents WHAT THE CUSTOMER ASKED FOR. `GET /jobs/:id/customer-request` (PURCHASE / SALES /
  MANAGEMENT / FINANCE) + `customer_request` on `GET /quotes/:id` = the inward unit's `reported_fault`, equipment model (`assemblies`),
  observed make / model, serial, customer DC and `suggested_line_description` ("Repair of <model> (S/N …) — reported fault: …").
  The new-quote builder seeds ONE REPAIR_SERVICE line from it (blank lines default to REPAIR_SERVICE); the engineer's material request
  is shown to Purchase only as "Engineer's parts: internal, for costing only" and is never copied into lines. Sales view / preview and
  the quote print show "Customer's request" / "Your request". Repair invoice lines carry NO part number (br08 `withReferences` REPAIR
  branch; `br04_quote_line_part_number` is no longer read for customer documents). No DB rule ties quote lines to MR lines (never did).
- **Service SAC fixed (061):** `br08_build_invoice` re-created from 033 with `'hsn_sac', '998732'` on every repair line (the rate row
  for the line type, else the default row, still gives the GST RATE). CHECK `br08_gst_rate_service_sac_fixed` (NOT VALID: history kept)
  = a service row (anything but PRODUCT_SALE) may only hold 998732; active rows were aligned. `PUT /admin/settings/gst-rates`: service
  rows ignore an omitted / blank code and refuse any other ("Service SAC is fixed at 998732…"); only PRODUCT_SALE takes an HSN.
  Admin › Company & tax shows "Service / repair SAC 998732" locked; repair invoice tables label the column SAC. Product HSN per item +
  the early flag (§4z "Missing HSN") unchanged.
- **External engineer work (062):** `br02_external_work_entries` (append-only, PURCHASE only via `br08_has_role`; guard
  `br02_guard_external_work`): entry_kind INSPECTION (description + BR-03 outcome) / MATERIAL_NEED (description + qty + UoM, optional
  Item Master item) / REPAIR_RESULT (work performed + root cause + parts replaced) / PHOTO (a same-company `/api/uploads/<id>`). Keyed to a
  send-out that NAMES an external engineer (`external_engineer_id` must equal the send-out's), not CANCELLED, job not CLOSED / CANCELLED;
  allowed while the job is OUTSOURCED (it is not a BR-03 / BR-07 table, so `br02_job_work_blocker` doesn't apply). `GET|POST
  /outsourcings/:id/work-entries` (GET also MANAGEMENT; `can_record` / `record_blocker`); audit `BR02_EXTERNAL_WORK_RECORDED` (after_state
  job_id). Photos also appear in `GET /jobs/:id/photos` as stage EXTERNAL with `external_engineer_name`. Records only (B-166): no MR /
  RFQ, no BR-03 report, the internal engineer still reports / tests / hands off after the receive-back. Internal engineers unchanged.
  UI: "External engineer work · <name>" section inside the send-out view (job Repair & test card + Outsourced drawer), with Record
  inspection / Add material needed / Record repair result / Add photo drawers.
  **SUPERSEDED by 063 (§4zg):** the external path is now official; work entries are PHOTO only (other kinds = 400 pointing at the
  063 actions), older notes are still listed.
- **Management work done:** `GET /management/engineer-work?from=&to=` (MANAGEMENT; default this month to today, company timezone,
  inclusive): totals internal / external / all, `rows` per engineer (INTERNAL employees with role ENGINEER, EXTERNAL `br02_external_engineers`;
  active ones with 0 included; vendor send-outs with no named engineer as an extra EXTERNAL row), `jobs` (max 500, `jobs_truncated`),
  `basis`. One count per job (B-167): EXTERNAL = first external repair report version (063), else the latest RECEIVED_BACK
  send-out (received_at); INTERNAL = every other job's first `br07_technical_handoffs` row. UI: Management › Jobs › "Engineer work" (`/mg/jobs/engineer-work`, From / To) + Overview card "Work done
  this month".

## 4zg. External engineer path = a complete alternative to the internal flow — migration 063 (31 Dec 2026)

Client (31 Dec 2026), SUPERSEDES B-166 "records only". External engineers have NO login: PURCHASE does every step in the Purchase
panel in the named external engineer's name, and those records ARE the job's official BR-03 / BR-07 rows. Internal jobs unchanged.
Tests: `test/external-engineer-work.e2e-spec.ts` (describe 4 = the whole path to RAISE_INVOICE + guards), `test/outsourcing.e2e-spec.ts`,
`test/flow.e2e-spec.ts`; UI `e2e/client-feedback-dec31.spec.ts` (3). Decisions B-166 (superseded), B-167 (basis), B-168..B-171.
- **Proxy assignment (063):** `job_assignments.external_engineer_id` (FK `br02_external_engineers`, CHECK external => ACCEPTED). The row's
  `engineer_id` = `assigned_by_id` = the Purchase actor; `br02_guard_external_assignment` (immutable, inserter must be PURCHASE, a live send-out
  must name that engineer). `br02_job_external_engineer(job)`. `br03_is_current_accepted_engineer` accepts ANY PURCHASE employee while the
  current accepted assignment is external, so the real BR-03 report / MR and BR-07 issue / consumption / return / repair report triggers are
  reused unchanged otherwise. Re-created from their latest definitions: `br07_guard_material_issue` / `_consumption` / `_return`
  (+ `br07_material_returns.external_engineer_id`), `br02_block_work_on_held_job` (issue allowed while OUTSOURCED on an external assignment),
  `br07_guard_repair_report_version` (external send-out replaces the repair session), `br07_guard_dispatch_release`.
- **Assign:** `POST /jobs/:id/outsourcing {external_engineer_id, ...}` also inserts the external assignment (ends the internal one; refused
  while parts are held; job -> ASSIGNED unless OUTSOURCED / ON_HOLD / CLOSED / CANCELLED; audit `BR02_JOB_ASSIGNED_EXTERNAL`). Cancel of a
  PLANNED send-out ends it. No parts at this step.
- **Inspection + parts:** `POST /outsourcings/:id/external-inspection {inspection_description, outcome, photos[>=1], parts?}` = BR-03 report
  version submitted + ACCEPTED in one tx (review ACCEPT by the same user; INSPECTION / REPORT_REVIEW stages done) + optional MR (lines =
  APPROVED Item Master items via the bridge, inserted PROCESSING = already in Purchase's hands). `POST /outsourcings/:id/external-parts`
  adds another MR. The MR drives normal sourcing (stock check, RFQ "Send to supplier", offers, customer quote of the customer's request
  §4zf, Sales send, acceptance, authorise, PO only after acceptance (053 / BR-05 gates unchanged), GRN, reserve).
- **Issue:** `POST /jobs/:id/material-issues` (unchanged route): holder = the Purchase actor, then the issue is ACKNOWLEDGED at once with the
  note "Handed over to external engineer <name>". **Repair:** `POST /outsourcings/:id/external-repair` (or `POST /jobs/:id/external-repair`)
  `{work_performed, root_cause?, parts_replaced_summary?, parts_used[{issue_id, quantity}]}` = BR-07 repair report version SUBMITTED (no
  SLA) + consumptions posted to the ledger; needs the external inspection first and every reserved part issued. **Return:** `POST
  /outsourcings/:id/issues/:issueId/return {quantity, return_reason?}` (or `/material-issues/:id/external-return`) = return + verify in one
  step (ledger ENGINEER_HELD -> MAIN). Audits `BR03_EXTERNAL_INSPECTION_RECORDED`, `BR03_EXTERNAL_MATERIAL_REQUEST_RECORDED`,
  `BR07_EXTERNAL_REPAIR_RECORDED`, `BR07_EXTERNAL_RETURN_RECORDED` (distinct actions, so engineer-facing alerts never go to the proxy).
- **Release without test:** `br07_dispatch_releases.handoff_id` nullable + `repair_report_version_id` (CHECK one basis);
  `br07_external_release_blocker(job)`: external repair result recorded, unit shipped AND received back (B-170). `POST /jobs/:id/dispatch-release`
  (unchanged route) or `POST /outsourcings/:id/release-for-dispatch`. Then dispatch -> invoice unchanged. Held parts don't block (shown).
- **Reads:** `GET /outsourcings/:id/work-entries` adds `official` (inspection, MRs + lines, parts_to_issue, issues issued / used / returned /
  held, repair, dispatch_released_at, `can_*` + `*_blocker` per action). `GET /jobs/:id/repair-status` adds `external_engineer` +
  `external_release_blocker`; `GET /jobs/:id` `current_assignment.external_engineer_name`; jobs list / MR inbox / job progress show
  "<name> (external)".
- **Next step (JOB):** CUSTODY + TEST skipped; RECORD_EXTERNAL_INSPECTION, ADD_EXTERNAL_PARTS, SHIP_TO_VENDOR, ISSUE_PARTS, RECORD_EXTERNAL_REPAIR,
  RECEIVE_FROM_VENDOR, RETURN_EXTERNAL_PARTS, RELEASE_FOR_DISPATCH (all PURCHASE, href `/p/jobs/<id>/repair-test`); never waits on an internal
  engineer. Alerts: `ntf_on_063_audit` (Sales info on the external inspection, DISPATCH_RELEASE_DUE); `ntf_task_pending` renamed `_053` and wrapped.
- UI: `src/pages/purchase/outsourcing/ExternalWork.tsx` (4 steps with drawers, bound to the step keys), Repair & test right panel = external
  release (no test), assign drawer + send-out copy explain the path.

## 4e. Working calendar — migration 012, src/modules/calendar

Client-confirmed: both companies Mon–Sat; Mon–Fri 09:30–18:30, Sat 09:30–16:00; lunch
13:30–14:15 excluded; holidays added by SYSTEM_ADMIN as announced (no preset list).
- `working_calendar_day_rules` (per ISO weekday, with break) is authoritative; one active
  calendar per company; `cal_seed_client_calendar()` seeds it (migration + dev seed).
- `cal_add_working_minutes` (lunch/Sunday/holidays count zero) and `cal_add_working_days`
  (same clock time on the Nth next working day †, start normalised to the next working
  instant, clamped to the target day's close — e.g. Fri 17:00 + 1 day = Sat 16:00).
- Wired: BR-03 edit-lock = `br03_self_edit_deadline()` (1 working hour); BR-07 test-start SLA.
- Only FUTURE holidays can be removed (DB trigger). API: `GET /calendars/current`,
  `GET /calendars/working-time`, `POST /calendars/holidays`, `POST /calendars/holidays/:id/remove`.

## 5. Blockers — do NOT build past BR-03 without these

From the integration audit (31 Oct 2026). These are missing/unconfirmed; building on
them = rework:
- **BR-01 canonical masters not delivered:** real Item Master, Supplier Master,
  Customer Contact Master. BR-03 uses a *bridge/status cache*, not the authoritative
  table. Get the real master schemas before BR-04/05 writes.
- **Inventory/stock ledger not delivered.** Every "stock check" in BR-04/05 is a
  *snapshot that posts nothing*. No committed reservation exists. Needs BR-06.
- ~~Working calendars unset~~ — RESOLVED 5 Nov 2026 (migration 012, §4e). Holidays still
  need to be entered by an admin as they are announced.
- **Supplier-PO financial authority (DOFA) unset.** Keep supplier-PO release blocked.
- **Quote total composition** (fee/freight/partial-sum rules) pending sign-off.

## 6. Confirmed commercial decisions (for when BR-04/05 unblock)
- Pricing: no formula; Purchase picks any supplier quote as reference, applies any %,
  **types final customer price manually**. Store reference + procurement offer; hide
  supplier cost from customer.
- Valid supplier quote: Purchase marks valid manually (supplier only quotes what was asked).
- ~~Assembly quotation: full component breakup shown to customer.~~ SUPERSEDED 31 Dec 2026 (client): the customer quote presents
  what the customer asked for (§4zf); the engineer's parts stay internal to Purchase.
- RFQ: **separate enquiry per job** (no cross-job grouping).
- Invoice after customer PO, travels with material at delivery; **30-day credit**
  (per-customer, default 30); dispatch allowed before payment.
- Masters: quotation allowed on Pending customer/assembly; **invoice blocked** until
  both are Approved. Customer authority = PO **or** Job Order **or** verified email.

**OPEN DECISION — discount ceiling conflict (flagged, not resolved):**
`br04_customer_quote_revisions` (migration 001, constraint `..._check4`) blocks any
quote revision more than 10% below the original authorised price unless an explicit
`higher_discount_approved_by_id` + `higher_discount_approved_at` + `higher_discount_reason`
is recorded. That 10% figure comes from the migration-001 *draft* schema (file marked
"NOT APPROVED / CLIENT REVIEW / DEVELOPER PROPOSAL") and conflicts with the pricing
rule above — "applies any %" implies no fixed threshold. The BR-04 API (`reviseQuote`)
does **not** auto-fill the approval fields; it requires the caller to explicitly supply
an approver + reason, and returns a clear 400 if a >10% discount is attempted without
them — but it does not decide whether the threshold itself should exist. Confirm with
Brightech whether to (a) keep the 10% gate with a real second-approver role, or
(b) drop the constraint entirely to match "no fixed threshold." Until confirmed, a
revision below -10% is blocked unless Purchase names an explicit approver (who is
currently not validated for any particular role/authority).

## 7. Conventions
- `/api` global prefix. DTO validation on every input. snake_case in DB, camelCase in TS
  (Prisma maps it). Timestamps in UTC. Money in integer paise or `numeric` — match the schema.
- **Error text (migration 034, 6 Dec 2026):** no internal table / function names in RAISE text (034 re-created the 3 that had
  them). The frontend cleans server text for display only (`src/lib/serverText.ts` in the UI repo: drops the `BR08:` prefix,
  `CLIENT-UNCONFIRMED` -> "Not set up yet", `--` -> `:`, reference codes in parentheses); keep writing messages that read well
  after that, and never rely on the UI to hide a table name.
  Since 8 Dec 2026 the UI also replaces any TECHNICAL text (framework 404 "Cannot GET /api/…", "x.property … should not exist",
  URLs / API paths, stack frames, raw DB errors, every 5xx message) with a plain sentence by status (`src/api/http.ts`
  `isTechnicalText` / `plainFailure`), and its crawler fails on such text (`e2e/raw-text.ts`). So a 5xx message is never
  shown: anything a user must read goes in a 4xx.
- **Mandatory fields (8 Dec 2026, no migration; catalogue + open questions in `MANDATORY_FIELDS.md`).** Every required
  string uses `@IsNotBlank()` (`src/common/validation/is-not-blank.ts`) before `@IsString()` — `@IsString()` alone accepts "" and
  "   ". A DB CHECK that requires a field conditionally is mirrored in the DTO with `@ValidateIf(...)` + `@IsNotBlank({ message })`
  so the user gets a specific sentence. The global ValidationPipe uses `validationExceptionFactory`: a missing / null / blank field
  = "<Field> is required." (nested: "Line 1: Quantity is required."; labels from `field-label.ts`). `DbErrorFilter` (global)
  turns any raw not-null / check-constraint error that still reaches the client into plain text ("Required for this step: …") —
  a safety net, not a substitute for the DTO rule. Frontend: `useRequired` + `required` on kit fields + `Drawer missing=` /
  `<MissingFields>` (asterisk, disabled submit, "Still needed: …"). Tests: `test/mandatory-*.e2e-spec.ts`, UI `e2e/mandatory.spec.ts`.
  Never make a field mandatory that the system did not already need: add it to the decisions list in MANDATORY_FIELDS.md instead.
- `GET /health` returns `version` = short git sha of the running build (`RAILWAY_GIT_COMMIT_SHA` / `GIT_COMMIT`, else null):
  compare it with the repo head to spot a stale deployment.
- **Money in text (migration 033, 3 Dec 2026): never show raw minor units.** A RAISE that interpolates money wraps it in
  `fmt_money_paise(paise [, currency])` / `fmt_money_rupees(numeric [, currency])` ('₹1,24,500.00'; other ISO codes
  'USD 1,234.50'); TS messages use `formatMoneyPaise` / `formatMoneyRupees` (src/common/money-format.ts); BR-10 CSV / XLSX
  exports write *_paise columns as "<name> (₹)" rupee decimals, PDF as '₹…'. Guard: `test/money-messages.e2e-spec.ts` scans
  the LIVE function catalogue + src/ exception strings and fails on an unformatted money argument. To change a message in an
  existing function, CREATE OR REPLACE it in a new migration from its latest definition (033 shows how).
- Put a `who/when/before/after` audit row on every significant write (audit table exists).
