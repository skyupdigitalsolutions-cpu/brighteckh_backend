# Brightech JMS — How the Built System Works

*Read from the code on 9 Dec 2026, at backend commit `225d048` and frontend commit `cc071af`. Every statement below comes from the API
controllers, services, database functions and triggers (`db/migrations`), or from the UI navigation (`src/auth/access.ts` in the
frontend). Where the code and the older design notes (CLAUDE.md, BR packages) disagree, this document follows the code and says so
in a **Gap** note. Anything not in the code is marked **Not built**.*

How to read the tables:
- **Role** names are the system's own: `PURCHASE`, `ENGINEER`, `SALES`, `STORES_QUALITY` (Stores / Quality), `FINANCE`, `MANAGEMENT`,
  `SYSTEM_ADMIN`, plus `EXTERNAL_COORD` (see §1).
- **Endpoint** is the API call the screen makes, for example `POST /jobs/:id/assign`.
- **"Audit"** means a row in the shared activity log (`activity_audit_log`) recording who did it, when, and the before/after values.
  The action name is given, for example `BR02_JOB_ASSIGNED`.

---

## 1. Roles & responsibilities

### 1.1 How access is enforced

- **Every user has exactly one role.** The role and the company come from the signed-in session (JWT), never from what a screen sends.
- **The server checks the role on every route.** A route may name the roles it allows (`@Roles`); a wrong role gets
  *"Insufficient role for this action"* (403). A route with no `@Roles` is open to any signed-in user of the company.
- **The company is checked on every request.** If a request names a `company_id` other than the user's own, it is refused with 403
  (`CompanyScopeGuard`).
- **Many steps are checked again in the database.** For example, only Finance can insert an invoice and only Purchase can verify a sales
  order. These checks still apply if someone calls the API directly.
- **Some approvals are configurable.** For those, the API route is open, and the database checks that the caller holds the role
  configured for that approval (§4).
- **Sign-in rules:**
  - A password reset by an admin, or a change by the user, ends all of that user's sessions at once.
  - While a password change is pending, every screen except *change password* is blocked.

**The code defines 8 roles, not 7.** The 8th, `EXTERNAL_COORD` (External coordinator):
- has **no screens**: the UI gives it an empty navigation;
- has **no route of its own**;
- can only reach the routes open to any signed-in user (uploads, health, and some unguarded reads; see the Gap below).

So in practice there are 7 working roles.

### 1.2 What each role can reach (screens)

| Role | Screens (top navigation in the UI) |
|---|---|
| **Engineer** (mobile) | My jobs (custody, inspection timer and report, material request, repair, test, handoff) · Returns worklist (inspect customer returns, give an opinion on supplier returns) |
| **Purchase** | Dashboard · Inward · Jobs · Requests (material requests) · Sourcing (RFQs / offers) · Quotes · Orders (supplier POs) · Sales & Supply (price product quotes, orders, outwards) · Stock (availability, journal, items, assemblies, equipment models, HSN codes, suppliers, customers) · Returns (customer RMAs and supplier returns) |
| **Sales** | Dashboard · To send · Sent · Responses (repair quotes) · Enquiries · Product quotes · Orders (product sales) · Returns (register RMAs) · Customers |
| **Stores / Quality** | Dashboard · Receive (GRN against a PO) · GRNs · Quarantine · Inventory (all read-only except GRN) |
| **Finance** | Product invoices · Advances · Returns & credits · Supplier AP · Masters (HSN codes, customers, suppliers) |
| **Management** | Overview · Jobs · Quotes · Purchase orders · Inventory · Masters (**all view-only**) · Reports (MIS) · Approvals (shown only if Management is the configured report-grant approver) · My access |
| **System Admin** | Role bindings · Report grants · Reports · My access · Sales policy · Masters · Settings (company & tax, authorisers, policies, calendar, numbering, warranty terms) · Users (password reset) |
| **External coordinator** | None |

### 1.3 Role × capability matrix

Legend:
- ✅ = can do it (server-enforced)
- 👁 = read only
- ⚙ = only if this role is the one configured for that approval (§4)
- — = no access

| Capability | Purch. | Eng. | Sales | Stores | Fin. | Mgmt | Admin |
|---|---|---|---|---|---|---|---|
| Register inward receipt (JIN), verify units, create Job ID, assign engineer | ✅ | — | — | — | — | 👁 list | — |
| Accept custody, inspect, write inspection report, raise material request | — | ✅ | — | — | — | — | — |
| Review inspection report; process material request / change requests | ✅ | — | — | — | — | 👁 | — |
| Stock check, RFQ, supplier offers, build and revise the customer quote | ✅ | — | — | — | — | 👁 quotes | — |
| Send the repair quote to the customer; record the customer's response | — | — | ✅ (own assigned quotes only) | — | — | — | — |
| Record customer PO / authority, authorise, release, reserve stock | ✅ | — | — | — | — | — | — |
| Create, release and track supplier POs | ✅ | — | — | — | — | 👁 (no prices) | — |
| Receive goods (GRN), photograph lines, post to stock / quarantine | — | — | — | ✅ | — | — | — |
| Issue material to engineer, verify returns, review test failures, dispatch release | ✅ | — | — | — | — | — | — |
| Repair sessions, repair report, test runs, technical handoff | — | ✅ | — | — | — | — | — |
| Dispatch batch, delivery challan, proof of delivery (repair) | ✅ | — | — | — | — | — | — |
| Repair tax invoice, payments, allocations, full credit note | — | — | — | — | ✅ | 👁 payments | — |
| No-charge waiver (closes a job) | — | — | ✅ | — | — | — | — |
| Product enquiry, send product quote, record response | — | — | ✅ | — | — | — | — |
| Price / issue product quotes, verify sales order, payment terms, reserve, outward, POD, close order | ✅ | — | — | — | — | — | — |
| Draft sales order, record customer authorisation, raise change request | ✅ | — | ✅ | — | — | — | — |
| Confirm advance received; issue product invoice / cash bill | — | — | — | — | ✅ | — | — |
| Customer return (RMA): register | — | — | ✅ | — | — | — | — |
| Customer return: approve / reject | ⚙ (loaded: Purchase) | — | — | — | — | — | — |
| Customer return: receive, verify, dispose, close | ✅ | — | — | — | — | — | — |
| Customer return: inspect returned unit | — | ✅ | — | — | — | — | — |
| Sales-return credit note and refund | — | — | — | — | ✅ | — | — |
| Supplier return: register, ship, remedies, close | ✅ | opinion | — | replacement GRN | — | 👁 | — |
| Supplier return: authorise | ⚙ (loaded: Purchase) | — | — | — | — | — | — |
| Supplier invoice / AP posting | — | — | — | — | ⚙ (loaded: Finance) | — | — |
| Create customer | — | — | ✅ | — | — | — | — |
| Approve customer | ⚙ (**not set**, §4) | — | ⚙ | ⚙ | ⚙ | ⚙ | ⚙ |
| Create supplier (no approval) | ✅ | — | — | — | — | 👁 | 👁 |
| Create / approve items, assemblies, equipment models | ✅ | — | — | — | — | 👁 | — |
| Edit item HSN code | ✅ | — | — | — | ✅ (HSN only) | — | — |
| MIS reports | — | own (if granted) | assigned customers (if granted) | — | if granted | if granted | if granted |
| Role bindings, report grants, settings, sales policy, authorisers, holidays, GST rates, users / password reset | — | — | — | — | — | — | ✅ |

### 1.4 What is hidden from each role

| Role | Hidden / masked |
|---|---|
| **Management** | **Supplier cost.** The Management PO view drops `unit_price`, currency and PO value. The full PO register is Purchase-only. The quote "cost & margin" panel is hidden in the UI. |
| **Stores / Quality** | All prices. The PO and GRN reads return quantities only; unit price, currency and payment terms are never selected. |
| **Sales** | Supplier offers, estimates and supplier prices on quote worklists. The sourcing records and SALES_ORDER PO prices on the sales desk. In MIS, Sales gets a receivables status with **no amounts**, limited to customers assigned to them. |
| **Engineer** | In MIS, "jobs" scope with **no customer fields**. The returns worklist carries no money. |
| **Everyone without a PII grant** | In MIS reports, **customer name and GSTIN are masked** (first 2 characters, then `*`) on screen and in exports. They are shown only to a holder of an active `PII_CUSTOMER` grant for every company in the request. Revoking the grant takes effect on the next call. |

> **Gap — unguarded reads.** Several reads have no `@Roles`, so any signed-in role in the company (including Engineer, Stores and
> External coordinator) can open them if it knows the record ID. Examples:
> - `GET /quotes/:id` and `GET /jobs/:id/quotes`: the customer quote with prices. Supplier prices are not included.
> - `GET /inward-receipts/:id`, `GET /jobs/:id`, `GET /invoices/:id`, `GET /invoices/:id/print`, `GET /sales-orders/:id`,
>   `GET /support-cases/:id`, `GET /inventory/availability`, `GET /inventory/journal`.
> - `GET /masters/items` and `GET /masters/assemblies`.
> - `POST /masters/assemblies/:id/bom`: any role can **add** BOM lines.
>
> The UI does not link to these screens for those roles, but the server does not stop the call.

---

## 2. The two verticals, end to end

### 2.1 Service / repair vertical

**The job's own status** (`service_jobs.status`) is set at only five points:

| Status | Set when | Set by |
|---|---|---|
| `JOB_CREATED` | A unit is verified and gets its Job ID | Purchase |
| `ASSIGNED` | An engineer is assigned (or reassigned) | Purchase |
| `ACCEPTED` | The engineer acknowledges custody | Engineer |
| `INSPECTION` | The engineer starts the first inspection session | Engineer |
| `CLOSED` | The job's invoice becomes fully PAID (automatic), **or** Sales records a no-charge waiver | Finance (payment) / Sales |

> **Gap.** The status values `AWAITING_ASSIGNMENT`, `ON_HOLD` and `CANCELLED` exist but **no code ever sets them**, so a job cannot be
> put on hold or cancelled. From inspection until closure the job stays at `INSPECTION`: quote, PO, repair, test and dispatch do not
> change it. Progress through those stages is shown by the job-progress view (`GET /jobs/:id/progress`), which works it out from the
> records of each stage. The status-history table only gets rows at closure.

**Step by step.** "Before → After" gives the status of the record that the step changes.

#### Intake (BR-02)
| # | Step | Endpoint | Role | Before → After | Writes / audit | Main rule |
|---|---|---|---|---|---|---|
| 1 | Register inward receipt | `POST /inward-receipts` | Purchase | → JIN `REGISTERED` | JIN number auto-issued · `BR02_INWARD_RECEIPT_CREATED` | Customer must be pending or approved |
| 2 | Add equipment group | `POST /inward-receipts/:id/equipment-groups` | Purchase | — | `BR02_EQUIPMENT_GROUP_CREATED` | Equipment model + quantity |
| 3 | Expand into units | `POST /equipment-groups/:id/expand` | Purchase | → each unit `PENDING` | N unit rows · `BR02_EQUIPMENT_GROUP_EXPANDED` | Active custody location |
| 4 | Unit photo | `POST /equipment-units/:id/photos` | Purchase | — | Photo row (no audit row) | — |
| 5 | Correct unit details | `PATCH /equipment-units/:id` | Purchase | — | `BR02_UNIT_DETAILS_UPDATED` | Only before verification |
| 6 | Verify unit → Job ID | `POST /equipment-units/:id/verify` | Purchase | Unit `PENDING → VERIFIED`; job → `JOB_CREATED` | Job number auto-issued · `BR02_UNIT_VERIFIED`, `BR02_JOB_CREATED` | **Photo required first**; one Job ID per unit |
| 7 | Assign engineer | `POST /jobs/:id/assign` | Purchase | Job → `ASSIGNED`; assignment `PENDING` | `BR02_JOB_ASSIGNED` / `_REASSIGNED` | Active engineer; reassignment needs a reason |

#### Custody, inspection, material request (BR-03)
| # | Step | Endpoint | Role | Before → After | Writes / audit | Main rule |
|---|---|---|---|---|---|---|
| 8 | Accept custody | `POST /jobs/:id/custody-ack` | Engineer | Assignment `PENDING → ACCEPTED`; job → `ACCEPTED` | `BR03_CUSTODY_ACKNOWLEDGED` | Must be the assigned engineer |
| 9 | Inspection timer (start / pause / resume / stop) | `POST /jobs/:id/inspection-sessions`, `/inspection-sessions/:id/pause, resume, stop` | Engineer | Job → `INSPECTION`; session `ACTIVE ↔ PAUSED → COMPLETED` | `BR03_SESSION_STARTED` / `_PAUSED` / `_RESUMED` / `_STOPPED` | Pause needs a reason |
| 10 | Write and submit report | `POST /jobs/:id/inspection-reports`, `/inspection-reports/:id/media`, `/inspection-reports/:id/submit` | Engineer | Report `DRAFT → SUBMITTED` | `BR03_INSPECTION_REPORT_CREATED`, `BR03_INSPECTION_VERSION_SUBMITTED` | **At least one inspection photo** |
| 11 | Review report | `POST /inspection-reports/:id/review` | Purchase | `SUBMITTED → ACCEPTED` or `RETURNED` | `BR03_INSPECTION_ACCEPTED` / `_RETURNED` | Returning needs a comment |
| 12 | Material request | `POST /jobs/:id/material-requests`, `/material-requests/:id/lines`, `/material-requests/:id/submit` | Engineer | `DRAFT → SUBMITTED` (1 working-hour self-edit window) | `BR03_MATERIAL_REQUEST_CREATED` / `_SUBMITTED` | Needs an **accepted** report; approved catalogue items only; **no approval step** |
| 13 | Start processing | `POST /material-requests/:id/start-processing` | Purchase | `SUBMITTED → PROCESSING` (locks engineer edits) | `BR03_MATERIAL_REQUEST_PROCESSING_STARTED` | — |
| 14 | Change request after lock | `POST /material-requests/:id/change-requests` → `/review` | Engineer → Purchase | MR → `CHANGE_REQUESTED` → `PROCESSING` | `BR03_CHANGE_REQUEST_CREATED` / `_REVIEWED` | **Gap:** accepting a change does not apply it to the lines |

#### Sourcing and customer quote (BR-04)
| # | Step | Endpoint | Role | Before → After | Writes / audit | Main rule |
|---|---|---|---|---|---|---|
| 15 | Stock check | `POST /jobs/:id/stock-checks` | Purchase | Shortages `OPEN` | `BR04_STOCK_CHECK_RECORDED` | Reads the ledger; posts nothing |
| 16 | RFQ → invite → offers → mark valid | `POST /jobs/:id/rfqs`, `/rfqs/:id/supplier-invites`, `/rfqs/:id/offers`, `/offer-lines/:id/mark-validity` | Purchase | RFQ `DRAFT → SENT → OFFERS_RECEIVED` | `BR04_RFQ_CREATED`, `_SUPPLIER_INVITED`, `_SUPPLIER_OFFER_RECORDED` (marking validity has no audit row) | One RFQ per job |
| 17 | Build quote | `POST /jobs/:id/quotes` (+ `/quotes/:id/revise`) | Purchase | Revision `DRAFT` | Quote number auto-issued · `BR04_QUOTE_CREATED` / `_REVISED` | Price typed by Purchase; discount over **5 %** needs a named approver + reason |
| 18 | Release to Sales | `POST /quotes/:id/release-to-sales` | Purchase | `DRAFT → RELEASED_TO_SALES` | `BR04_QUOTE_RELEASED_TO_SALES` | Names the Sales person |
| 19 | Send to customer | `POST /quotes/:id/send` | Sales (the assigned person) | `RELEASED_TO_SALES → SENT` | `BR04_QUOTE_SENT` | Only the assigned Sales person |

#### Customer response and authorisation (BR-05)

> These steps write to the separate BR-05 event log (`br05_audit_events`), **not** the shared activity log. So they do not appear in
> the Purchase "last activity" or overview feed (**Gap**).

| # | Step | Endpoint | Role | Before → After | Writes / audit | Main rule |
|---|---|---|---|---|---|---|
| 20 | Record customer response | `POST /jobs/:id/quote-responses` | Sales (assigned) | Quote stays `SENT` | `BR05_QUOTE_RESPONSE_RECORDED` | Latest revision, already sent |
| 21 | Customer authority (PO / Job Order / email) | `POST /jobs/:id/customer-authority` → `/customer-authority/:id/verify` | Purchase | `RECEIVED → VERIFIED` | `BR05_CUSTOMER_AUTHORITY_RECORDED` / `_VERIFIED` | PO/Job Order needs its number; email needs sender + time |
| 22 | Allocate order to job | `POST /jobs/:id/order-allocations` → `/order-allocations/:id/verify` | Purchase | `PROPOSED → VERIFIED` | `BR05_ORDER_ALLOCATION_CREATED` / `_VERIFIED` | Same customer as the JIN |
| 23 | Authorise job | `POST /jobs/:id/authorisations` | Purchase | → `AUTHORISED` | `BR05_JOB_AUTHORISED` | Verified authority + allocation; quote sent and not expired |
| 24 | Stock recheck → release → reserve | `POST /jobs/:id/stock-rechecks`, `/jobs/:id/release`, `/jobs/:id/reservations` | Purchase | Release `RELEASED`; reservation `PROPOSED → COMMITTED` | `BR05_STOCK_RECHECK_RECORDED`, `BR05_JOB_RELEASED`, `BR05_RESERVATION_PROPOSED` / `_COMMITTED` | Stock is reserved in the inventory ledger |

> **Gap:** authorisation does not require the customer's response to be *Accepted*. Any recorded response lets the steps continue.

#### Supplier purchase (BR-06, only if stock is short)
| # | Step | Endpoint | Role | Before → After | Writes / audit | Main rule |
|---|---|---|---|---|---|---|
| 25 | Create PO | `POST /jobs/:id/purchase-orders` | Purchase | → `DRAFT` | PO number auto-issued · `BR06_PO_CREATED` | Job released; one supplier per PO |
| 26 | Release / acknowledge / ship | `POST /purchase-orders/:id/release`, `/acknowledge`, `/shipment` | Purchase | `DRAFT → RELEASED → ACKNOWLEDGED → SHIPPED` | `BR06_PO_RELEASED` / `_ACKNOWLEDGED` / `_SHIPPED` | **No value / authority limit on release** (see §7) |
| 27 | Goods receipt (GRN) | `POST /purchase-orders/:id/grns`, `/grn-lines/:id/media`, `/grn-lines/:id/post` | Stores | PO → `RECEIVED` when every line is fully posted | GRN number auto-issued · stock into Main store (accepted) or Quarantine (rejected / held) · `BR06_GRN_CREATED`, `_GRN_LINE_DISPOSED`, `_GRN_LINE_POSTED`, `_PO_RECEIVED` | **Photo required before posting**; PO must be acknowledged or shipped |

#### Repair and test (BR-07)
| # | Step | Endpoint | Role | Before → After | Writes / audit | Main rule |
|---|---|---|---|---|---|---|
| 28 | Issue material to engineer | `POST /jobs/:id/material-issues` | Purchase | Issue `ISSUED`; stock Main → engineer-held | `BR07_MATERIAL_ISSUE_CREATED` / `_ISSUED` | Whole committed reservation |
| 29 | Engineer acknowledges, consumes, returns | `POST /material-issues/:id/acknowledge`, `/consumptions`, `/material-consumptions/:id/post`, `/material-issues/:id/returns` | Engineer | `ISSUED → ACKNOWLEDGED`; consumption `POSTED`; return `REQUESTED` | `BR07_MATERIAL_CUSTODY_ACKNOWLEDGED`, `_CONSUMPTION_*`, `_RETURN_REQUESTED` | — |
| 30 | Verify returned material | `POST /material-returns/:id/verify` | Purchase | `REQUESTED → VERIFIED / REJECTED` | Stock back to Main · `BR07_RETURN_VERIFIED` / `_POSTED` | — |
| 31 | Repair timer and report | `POST /jobs/:id/repair-sessions` (+ pause / resume / stop), `/jobs/:id/repair-report` | Engineer | Session `ACTIVE → COMPLETED`; report `SUBMITTED` | Test-start SLA clock starts · `BR07_REPAIR_*` | **Repair needs acknowledged issued material** (see Gap) |
| 32 | Test run and result | `POST /jobs/:id/test-runs`, `/test-runs/:id/result` | Engineer | Result `PASS` / `FAIL` (cannot be changed) | SLA clock closed as met / breached · `BR07_TEST_RUN_STARTED`, `_PASSED` / `_FAILED` | After 2 fails, every further fail needs a Purchase review |
| 33 | Test-failure review | `POST /jobs/:id/test-failure-reviews` | Purchase | Decision `CONTINUE` / `STOP` | `BR07_TEST_FAILURE_REVIEWED` | `STOP` has no further path (**not built**) |
| 34 | Technical handoff | `POST /jobs/:id/technical-handoff` | Engineer | — | `BR07_TECHNICAL_HANDOFF` | Latest test passed |
| 35 | Dispatch release | `POST /jobs/:id/dispatch-release` | Purchase | — | `BR07_DISPATCH_RELEASED` | Once per job |

> **Gap — labour-only jobs.** A repair session can only start once the engineer has acknowledged issued material. A job that needs
> **no parts** (labour only, no fault found) therefore cannot record a repair, test or dispatch release. Its only exit is the Sales
> no-charge waiver.

#### Dispatch, invoice, payment, closure (BR-08)
| # | Step | Endpoint | Role | Before → After | Writes / audit | Main rule |
|---|---|---|---|---|---|---|
| 36 | Dispatch batch | `POST /dispatch-batches` | Purchase | → `DRAFT` | `BR08_DISPATCH_BATCH_CREATED` | Jobs dispatch-released; one customer per batch |
| 37 | Dispatch + delivery challan | `POST /dispatch-batches/:id/dispatch` | Purchase | `DRAFT → DISPATCHED` | DC number auto-issued (e.g. `417/BIAPL/NA/2026-27`) · `BR08_DISPATCHED_DC_ISSUED` | Customer's own equipment: nothing posted to stock |
| 38 | Proof of delivery | `POST /dispatch-batches/:id/proof-of-delivery` | Purchase | — | `BR08_PROOF_OF_DELIVERY` | Starts the warranty clock |
| 39 | Tax invoice (or cash bill) | `POST /invoices/preview` → `POST /invoices` | Finance | → `ISSUED` (cannot be edited) | Number e.g. `BIAPL/496/26-27`, or `CB/…` for a cash bill · `BR08_INVOICE_ISSUED` | All jobs from **one** dispatch batch; customer **and** equipment model approved; company profile complete; lines copied from the authorised quote |
| 40 | Record payment, allocate | `POST /payments`, `/payments/:id/allocations` | Finance | Invoice `ISSUED → PARTIALLY_PAID → PAID`; at PAID, **jobs → CLOSED** | `BR08_PAYMENT_RECEIVED`, `_PAYMENT_ALLOCATED`, `_JOB_CLOSED_FULLY_PAID` | Cannot allocate more than the receipt or the invoice balance |
| 41 | Full credit note | `POST /invoices/:id/credit-note` | Finance | Invoice → `CANCELLED`; payments returned to customer credit | `BR08_CREDIT_NOTE_INVOICE_CANCELLED` | Warranty failure within the warranty term, or invoice correction. A closed job stays closed. |
| 42 | No-charge waiver | `POST /jobs/:id/waiver` | Sales | Job → `CLOSED` | `BR08_JOB_WAIVED_NO_CHARGE` | Job not on a live invoice |

> **Gap — screens.** Steps 36–42 and the warranty case below exist in the API, but **the UI has no screens for them**:
> - repair dispatch batch, delivery challan and POD;
> - repair tax invoice;
> - recording customer payments and allocating them;
> - full credit note;
> - no-charge waiver;
> - the BR-09 support case.
>
> In the UI, the repair flow ends at **dispatch release**. Finance's screens cover product invoices, advances, returns and supplier AP.

#### After-sales warranty case (BR-09; API only, no screens)

The case moves `REGISTERED → UNDER_REVIEW → DECIDED → CLOSED`. It can also be put `ON_HOLD` or `CANCELLED`.

1. **Sales** registers the case.
2. **Purchase** matches it to the original job and starts the review.
3. If the unit comes back, it gets a **new** JIN and Job ID, linked as a repeat (`POST /jobs/:id/repeat-link`).
4. The **Engineer** writes the technical assessment.
5. The **configured approver** (§4) decides.
6. **Finance** fulfils or declines any credit-note request.
7. **Purchase** closes the case.

The warranty term is set per equipment model (default 3 months from POD). Closing a case never changes the job.

### 2.2 Sales / supply (product sales) vertical

Product sales sell Item Master items from stock. They never create a repair job.

**Status sets:**

| Record | Statuses | Set by the API | Set automatically by the database |
|---|---|---|---|
| Enquiry | `RECEIVED`, `QUOTED`, `CANCELLED` | Received, Cancelled | Quoted (when a quote is created) |
| Quote revision | `DRAFT`, `ISSUED`, `CANCELLED` | All | — |
| Sales order | `DRAFT`, `VERIFIED`, `PART_DELIVERED`, `DELIVERED`, `CANCELLED`, `CLOSED` | Draft, Verified, Draft → Cancelled | Part-delivered / Delivered (from POD), Cancelled (all lines cancelled), Closed (closure review) |
| Order line | `OPEN`, `PART_DELIVERED`, `DELIVERED`, `CANCELLED` | — | All |
| Reservation | `REQUESTED`, `CONFIRMED`, `FAILED`, `RELEASED`, `CONSUMED` | All, each checked against the stock ledger | — |
| Outward | batch `DRAFT → DISPATCHED / CANCELLED`; line `DRAFT → PICKED → DISPATCHED → DELIVERED` | Draft, Picked, Cancelled | Dispatched, Delivered |
| Invoice | `ISSUED`, `PARTIALLY_PAID`, `PAID`, `CANCELLED` | Issued | The rest |

**Step by step:**

| # | Step | Endpoint | Role | Before → After | Writes / audit | Main rule |
|---|---|---|---|---|---|---|
| 1 | Enquiry | `POST /sales-enquiries` | Sales | → `RECEIVED` (`SE-…`) | `BR11_ENQUIRY_REGISTERED` | Customer not rejected / inactive |
| 2 | Create quote | `POST /sales-quotes` | Purchase | Enquiry → `QUOTED`; revision `DRAFT` (`SQ-…`) | `BR11_QUOTE_CREATED` | — |
| 3 | Add lines, issue | `POST /sales-quote-revisions/:id/lines`, `/issue` | Purchase | `DRAFT → ISSUED` (cannot be changed after) | `BR11_QUOTE_LINE_ADDED`, `_QUOTE_ISSUED` | **Customer approved**; items approved; validity not past |
| 4 | Send; record response | `POST /sales-quote-revisions/:id/dispatch`, `/responses` | Sales | No status change | `BR11_QUOTE_SENT`, `_QUOTE_RESPONSE_RECORDED` | Revision issued |
| 5 | Draft order | `POST /sales-orders` | Sales or Purchase | → `DRAFT` | `BR11_ORDER_DRAFTED` | Latest issued, unexpired revision; prices copied from the quote |
| 6 | Customer authorisation | `POST /sales-orders/:id/authorisations` | Sales or Purchase | Evidence `PENDING` | `BR11_ORDER_AUTHORISATION_RECORDED` | PO number / email sender required |
| 7 | Verify order | `POST /sales-orders/:id/verify` | Purchase | `DRAFT → VERIFIED` (`SO-…`) | `BR11_ORDER_VERIFIED` | Verified evidence |
| 8 | Payment terms | `POST /sales-orders/:id/payment-terms` | Purchase | — | `BR11_PAYMENT_TERMS_RECORDED` | No advance / fixed / % / full, with evidence |
| 9 | Confirm advance | `POST /sales-orders/:id/payment-terms/confirm-advance` | Finance | Advance confirmed | `BR11_ADVANCE_CONFIRMED` | Receipt of the same customer covers it |
| 10a | Reserve stock | `POST /sales-order-lines/:id/reservations` | Purchase | `REQUESTED → CONFIRMED` (or `FAILED`) | `BR11_RESERVATION_REQUESTED` / `_CONFIRMED` / `_FAILED` | Order verified; **advance cleared** if one is required |
| 10b | …or source from a supplier | `POST /sales-order-lines/:id/sourcing-authorisations` → `POST /sales-orders/:id/purchase-orders` → release / ack / ship → GRN (Stores) | Purchase; Stores for the GRN | PO `DRAFT → … → RECEIVED` | `BR06_SALES_SOURCING_AUTHORISED`, `BR06_SALES_ORDER_PO_CREATED`, then as repair steps 26–27 | Non-cheapest supplier needs an MD approver. **Gap:** received goods go to general stock and are not reserved for this order. |
| 11 | Outward: create, packing photo, pick | `POST /sales-outwards`, `/sales-outward-lines/:id/packing-evidence`, `/pick` | Purchase | Batch `DRAFT`; line `DRAFT → PICKED` | `BR11_OUTWARD_CREATED`, `_PACKING_EVIDENCE_ADDED`, `_OUTWARD_LINE_PICKED` | Confirmed reservation; serial numbers for serial-tracked items |
| 12 | Dispatch | `POST /sales-outwards/:id/dispatch` | Purchase | `DRAFT → DISPATCHED` (`SOUT-…`) | Stock issued out of Main store · `BR11_OUTWARD_LINE_ISSUED`, `_OUTWARD_DISPATCHED` | **Every line picked + packing photo** |
| 13 | Tracking, POD | `POST /sales-outwards/:id/tracking-events`, `/sales-outward-lines/:id/delivery` | Purchase | Line → `DELIVERED`; order → `PART_DELIVERED / DELIVERED` | `BR11_TRACKING_RECORDED`, `_DELIVERY_RECORDED` | Delivered POD needs the receiver's name + POD document |
| 14 | Invoice / cash bill | `POST /sales-invoices/preview` → `POST /sales-invoices` | Finance | → `ISSUED` | `BR08_PRODUCT_SALES_INVOICE_ISSUED` | Invoice trigger (loaded: **on dispatch**); product GST rate; **item HSN code**; customer approved; tax invoice needs the customer GSTIN, otherwise a cash bill |
| 15 | Payment | `POST /payments`, `/payments/:id/allocations` | Finance | Invoice → `PAID` | `BR08_PAYMENT_*` | **No UI** for recording receipts. Paying does not close the order. |
| 16 | Change request | `POST /sales-orders/:id/change-requests` → `/sales-change-requests/:id/decide` | Sales / Purchase → Purchase | `PENDING → APPROVED / REJECTED` | `BR11_CHANGE_REQUESTED`, `BR11_CHANGE_<decision>` | **Only an approved cancellation changes data.** Other kinds (price, quantity, substitution…) are recorded only. |
| 17 | Close order | `POST /sales-orders/:id/close` | Purchase | `DELIVERED → CLOSED` | `BR11_ORDER_CLOSED` | Every line delivered = invoiced = accepted; full payment first only if the policy says so (loaded: no) |

> **Gaps (sales):**
> - **A partial POD is a dead end.** The first "delivered" POD marks the outward line delivered whatever the quantity, and a second
>   POD for the remainder is refused. If that first quantity is short, the order line can never reach *delivered*, and the order
>   cannot close.
> - **Advance check skipped under an ADVANCE trigger.** If the invoice trigger is set to `ADVANCE`, the invoice step does not re-check
>   that the advance was confirmed. Not reachable with the loaded setting, which is `DISPATCH`.
> - **No customer acceptance needed.** Drafting or verifying an order does not require a recorded *Accepted* response.

**Product returns:**

- **Customer returns (BR-12).** The case moves `REGISTERED → AUTHORISED → CLOSED` (or `REJECTED` / `ON_HOLD` / `CANCELLED`).
  1. **Sales** registers it against the original sales order.
  2. The **configured approver** (loaded: Purchase; never the person who registered it) approves inside the return window
     (loaded: 15 days). This issues the RMA number (`RMA-…`).
  3. **Purchase** receives the goods (`RREC-…`) and verifies them with photos; the goods go into Quarantine stock.
  4. The **Engineer** inspects the returned unit.
  5. **Purchase** chooses a disposition: restock, keep in quarantine, refurbish, reject back, replace (replacement outward `ROUT-…`),
     credit or refund (Finance: partial sales-return credit note and refund), or repair (linked to a new repair job).
  6. **Purchase** closes the case once every hand-off is verified.
- **Supplier returns (BR-13).**
  1. **Purchase** registers the return against a PO and GRN.
  2. The **configured approver** (loaded: Purchase; never the person who registered it) authorises it (`SRN-…`). Stock is reserved.
  3. **Purchase** packs it with photos and hands it over (`VOUT-…`); the stock moves out.
  4. **Purchase** records the supplier's acknowledgement, raises and resolves any disputes, and records the remedy (replacement GRN by
     Stores, credit, refund or rejection).
  5. AP requests are posted by the AP officer (loaded: Finance).
  6. **Purchase** closes the case.

---

## 3. Mandatory fields & validations

### 3.1 What the user sees when something is missing or wrong

| Situation | Message shown |
|---|---|
| Required field missing, empty or only spaces | **"<Field> is required."** (for example "Customer is required.", "POD document is required.") |
| Required field inside a line | **"Line 2: Quantity is required."** |
| Conditionally required field | Its own sentence, for example "Priority reason is required for URGENT / CRITICAL." |
| Wrong format with a custom rule | e.g. "GSTIN must be 15 characters, like 29AABCB1234C1Z5." · "HSN code must be 4 to 8 digits." · "State must be a 2-digit GST state code." |
| Wrong format with no custom rule | **Gap:** the raw technical text, for example "customer_id must be a UUID" |
| A database rule catches a missing value | "Required for this step: A, B. Fill in the missing details and try again." |
| Wrong role | "Insufficient role for this action" (403) |
| Another company's data | "company_id does not match the company of the authenticated user" (403) |
| Session ended | "session ended: please sign in again" (401) |
| Password change pending | "You must change your password before continuing." (403) |
| Too many attempts | "Too many attempts. Please wait a few minutes and try again." (429) |

The UI adds its own layer on top:
- it marks required fields with an asterisk;
- it disables Submit and lists "Still needed: …" until every required field is filled;
- it never shows a server address, a field name or a 5xx error text; a plain sentence replaces them.

### 3.2 Required fields by flow

| Flow | Required | Conditional rules |
|---|---|---|
| Inward receipt (JIN) | Customer, receipt date/time, channel (walk-in / courier) | Customer DC number unless "DC missing" is recorded · priority reason for Urgent / Critical |
| Equipment group / units | Equipment model, quantity (≥1); custody location + custodian; photo file; engineer to assign | Reassignment reason |
| Inspection | Description + outcome on submit; pause reason; photo | Purchase **return** needs a comment |
| Material request | Priority; item + quantity per line; change reason | Required-by reason if a date is given · preference reason if a preferred make / part is given |
| RFQ / offers | Technical specification per line; supplier name; offered qty + price | Preference reason if a manufacturer preference is given |
| Repair quote | Quote type; per line: type, description, qty, UOM, net unit price; revision reason; Sales assignee | Inspection-fee agreement reference if a fee is charged · discount reason if an approver is named |
| Customer authority | Authority type | PO / Job Order → order reference · email → sender + received time |
| GRN | Received quantity per line; photo; accepted / rejected / held quantities | — |
| Repair / test | Repair work performed; test procedure; result; failure-review comment; pause reason | — |
| Dispatch / POD | Customer, carrier, destination address, jobs; receiver's name + time | — |
| Payment | Customer, amount, received date, payment mode | — |
| Credit note / waiver | Reason code + reason | Failed job for a warranty-failure credit note |
| Product enquiry | Customer, channel, details; per line: description, qty, UOM | — |
| Sales order | Quote revision; per line: accepted qty; evidence document | Customer PO → PO number · email → sender · advance kind ≠ none → amount · percentage → percent |
| Outward / POD | Recipient, destination address, dispatch mode; packing photo; pick note | Courier → carrier · Other → mode note · Delivered → receiver's name + POD document · Failed / damaged → remarks |
| Customer return | Customer, sales order, type, channel, complaint; per line: qty + reason | Photo needs its receipt line · reject → return-to-customer ref · courier → carrier |
| Supplier return | PO, GRN; per line: source location + reason | Defect photo needs its case line · disputed qty → dispute note |
| Customer (master) | **Customer name, duplicate-review note** | — |
| Supplier (master) | **Legal name, duplicate-review note** | — |
| Equipment model | **Name, duplicate-review note** | — |
| Item | Record type, name, class (CC/SS/TT), base UOM, use case, stock flag, duplicate-review note | — |
| Assembly | Name, class, type, core function, BOM status, repairable / saleable flags, duplicate-review note | — |
| Change password | Current, new and confirm password | 10–72 characters; 3 of lower / upper / digit / symbol; must not contain the login ID; must differ from the current password |

### 3.3 Business-rule validations (beyond required fields)

- **Photos are required** before a unit is verified, before an inspection report is submitted, before a GRN line is posted, before a
  product outward is dispatched (packing photo), and before a customer return is verified.
- **Duplicate checks** on customers, suppliers, equipment models and items are covered in §5.
- **Company scope:** every record must belong to the user's company. Customers are per company; suppliers, items and equipment models
  are shared between companies.
- **Immutability.** These cannot be changed once created, and the database refuses any attempt:
  - JIN, job, invoice, credit note and DC numbers;
  - item and assembly codes and classes;
  - issued invoices, issued quotes, test results and posted stock movements.
- **Stock.** No step can take more than the allocatable stock. Every stock movement goes through one ledger function and is recorded.
- **Repeat submissions.** Stock reservations, invoice issue and refunds take an `Idempotency-Key`, so a double click does not do the
  work twice.

---

## 4. Approvals & gated actions

**What happens when no approver is set:** the action is **refused**, with a message saying it is not set up yet and who must set it.
The system never picks an approver by default. Approver roles are set by the System Admin in **Settings › Authorisers**
(`company_policy_config`, the BR-09 and BR-10 authority tables).

| Approval point | Approver (loaded value) | Blocked until approved | Approver ≠ requester enforced? | If not set |
|---|---|---|---|---|
| **New customer** | `customer_approval_authority_role` — **NOT SET** in the loaded config | Customer stays **pending**: quotes and JINs are allowed, but **invoices and product-quote issue are blocked** | No | Refused: "Customer approval is not set up yet: a System Admin must choose who approves customers (Settings > Authorisers). Until then new customers stay pending." |
| **New supplier** | **No approval step.** Purchase creates the supplier as Active (migration 037) | Nothing | n/a | n/a |
| Items / assemblies | Purchase (fixed) | Item cannot be stocked, sold or invoiced until Active | No (Purchase both creates and approves; **no audit row on approval**) | — |
| Equipment models | Purchase (fixed) | Repair invoice needs the model approved | No | — |
| Inspection report | Purchase (fixed) | Material request | Different roles by design | — |
| Material change request | Purchase (fixed) | Change after the edit lock | Different roles | — |
| Repair-quote discount above the limit | Any named employee (no role check) | Quote revision more than **5 %** below the original (10 % if unset) | **No** (the requester can name themselves) | — |
| Non-cheapest supplier on a sales sourcing | Named MD approver (role not checked) | Sourcing authorisation | No | — |
| Test failures (2+) | Purchase (fixed) | Next test cycle | Different roles | — |
| Warranty claim decision | `CLAIM_DECISION` = Purchase | Case decision | No | Refused "…no CLAIM_DECISION approver role is configured…" |
| Goodwill | `GOODWILL_APPROVAL` = Purchase | Case closure | No | Refused (same pattern) |
| Refund / replacement review | `REFUND_REPLACEMENT_REVIEW` = Finance; `REPLACEMENT_APPROVAL` = Sales | Credit-note request, closure | No | Refused |
| Customer return (RMA) | `customer_return_authority_role` = Purchase | RMA number, receipt and everything after | **Yes** | Refused "…no RMA authorisation role is configured…" |
| Advance replacement | `REPLACEMENT_APPROVAL` = Sales | Replacement before the return arrives | **Yes** | Refused |
| Cross-company return receipt | `cross_company_custody_authority_role` — **NOT SET** | Any return received into another company | No | **Blocked** |
| Supplier return | `supplier_return_authority_role` = Purchase | SRN, stock hold, shipping | **Yes** | Refused |
| Supplier AP posting / supplier invoice | `supplier_refund_authority_role` = Finance | Vendor credit / refund postings | — | Refused |
| Supplier write-off / partial settlement | `supplier_writeoff_authority_role` — **NOT SET** | Partial-settlement remedy | **Yes** | **Blocked** |
| Supplier formal claim + AP requests | `canonical_supplier_master_live` flag — **NOT SET** | Formal claim and every AP request | — | **Blocked** ("the canonical Supplier Master is not live…") |
| MIS report grant: standard | System Admin of the grantee's company | Grant activation | **Yes** (no self-grant, no self-approval) | — |
| MIS report grant: financial (margin, receivables, audit) | `FINANCIAL_GRANT` = Management (never System Admin) | Grant activation | **Yes** | Refused |
| MIS report grant: another company | `CROSS_COMPANY_GRANT` — **NOT SET** | Any cross-company grant | **Yes** | **Blocked** |
| Repair or product invoice | Company invoicing profile (GSTIN, address, bank) | Every invoice for that company | — | "company invoicing profile incomplete…" (CHN's address and bank are still empty) |
| Product invoice | Invoice trigger = **Dispatch**; product GST rate = 18 %; item HSN | Product invoicing | — | Refused "…not configured…" |
| Sales-order closure | Full-payment-before-closure = **No** | Closure | — | Refused if unset |
| Sales advance | Advance policy = **None** (no advance unless the order's terms say so) | Reservation / sourcing when terms require an advance | — | — |
| Supplier PO release (DOFA) | **None.** Any Purchase user can release a PO of any value | Nothing | No | — |
| Full credit note (BR-08) | Finance raises and approves in one step | — | No | — |

**Summary of what is blocked today because no value is loaded:**
- customer approval, and so customer invoicing;
- cross-company return receipts;
- supplier partial settlements;
- supplier formal claims and AP requests;
- cross-company MIS grants;
- warranty-case SLA due dates;
- invoicing for CHN, whose address and bank details are missing.

---

## 5. Master data

| Master | Who creates | Starts as | Who approves | Can edit afterwards | Code issued |
|---|---|---|---|---|---|
| **Customer** (one company) | Sales (also from inside *New enquiry*) | Pending approval (credit days default 30) | The configured approver (**not set**, §4) | Sales, while pending or rejected; editing a rejected customer resubmits it. **Approved customers cannot be edited.** | `CUST-<company code>-000001` (per-company counter) |
| **Supplier** (shared) | Purchase | **Active immediately** | No approval | **Not editable** (no edit route) | `SUP-00001` |
| **Equipment model** (what a JIN picks) | Purchase | Pending approval | Purchase (cannot reject one already used on a JIN) | No edit route; warranty months set by System Admin | `EQM-000001` |
| **Item** (Item Master, shared) | Purchase | Draft | Purchase → Active | Purchase: operational fields + HSN. Finance: **HSN only**. Code and class can never change. | 12 digits = class CC + SS + TT + 6-digit sequence (class must exist in the code dictionary) |
| **Assembly** (Assembly Master) | Purchase | Draft | Purchase → Active | BOM lines added (**any role**, Gap §1) | Same 12-digit format |

**Duplicate prevention.** Names are compared ignoring case, spaces and punctuation. While the user types, a live check lists possible
matches.

| Master | Hard block (cannot save) | "Suspected duplicate" (must tick *confirm not duplicate*) | Shown as a hint only |
|---|---|---|---|
| Customer | **Same GSTIN** in the company: "This GSTIN is already registered to customer {code} ({name}). Use that customer instead of creating a duplicate." | Same name | Similar name, same mobile / WhatsApp, same email |
| Supplier | **Same GSTIN** | Same legal name | Similar name, same mobile, same email |
| Equipment model | — | Same name | Similar name |
| Item / assembly | — | Same name on a live record | Same name on a retired record, similar name / description |

Every new master also needs a **duplicate-review note** (what was checked and why this is new). A customer's GSTIN must match its state
code. Every create, update, approval and rejection writes an audit row, with one exception: item and assembly approval (Gap).

---

## 6. Money & data handling

- **Storage — two conventions:**
  - **Integer paise** (₹1 = 100 paise): invoices, receipts, allocations, credit notes, refunds, all product-sales prices, customer
    returns and supplier AP.
  - **Rupee decimals** (`numeric`): the older repair-side purchasing and quoting tables (repair quote totals, supplier offer prices,
    supplier PO unit prices), and the PO register's `value_pre_tax`.

  GST is calculated on the server, per line, rounded half-up to the paisa:
  - customer in the same state as the company: CGST 9 % + SGST 9 %;
  - otherwise: IGST 18 %;
  - cash bills: no GST.

  Totals are **not** rounded to the nearest rupee.
- **Formatting.** Money is always shown as **₹1,24,500.00** (Indian grouping), or `USD 1,234.50` for other currencies:
  - in database messages: `fmt_money_paise` / `fmt_money_rupees`;
  - in server messages: `formatMoneyPaise` / `formatMoneyRupees`;
  - in MIS exports: CSV / XLSX columns are renamed "<name> (₹)" and written in rupees; PDFs print ₹.

  A test scans every message and fails if raw paise would be shown.
- **Masking by role.** See §1.4: Management sees no supplier cost, Stores sees no prices, Sales sees no supplier cost and no receivable
  amounts, Engineers see no customer fields in MIS, and MIS customer name / GSTIN are masked without a PII grant.
- **Files.** Uploaded files (photos, PODs, evidence) are stored on the API server's disk and served only to users of the same company.
  Allowed types: JPEG, PNG, WebP, HEIC, MP4, MOV, PDF. No SVG or HTML. Up to 25 MB.
- **Passwords.**
  - Hashed; never logged or stored in clear.
  - An admin reset gives a one-time temporary password, which must be changed at the next sign-in.
  - **Not built:** "forgot password" by email. The forgot-password page says to contact the System Admin.

---

## 7. Config gaps & NOT BUILT

### 7.1 Biggest missing piece: notifications and reminders

**Not built at all.** The backend has no email, SMS or WhatsApp sending, no mail provider, and no scheduler or background job. Nothing
in the system sends a message or a reminder. In particular:
- a customer is **never notified** of a quote, dispatch, invoice or return;
- staff are **never alerted** to new work: they must open their worklist;
- the stored **quote follow-up (5 days)** has nothing behind it: no reminder is generated;
- MIS alerts report "Alert thresholds and recipients are not set yet, so no alerts are sent";
- WhatsApp numbers and emails are stored on customers and suppliers as contact details only.

### 7.2 Waiting on configuration (built, but blocked or empty until set)

| Item | Effect today |
|---|---|
| Customer approver | No customer can be approved, so no customer can be invoiced |
| Cross-company return custody approver | Cross-company return receipts blocked |
| Supplier write-off approver | Partial settlements blocked |
| Canonical Supplier Master "live" flag | Supplier formal claims and AP requests blocked |
| Cross-company MIS grant approver | Cross-company reports blocked |
| CHN address + bank | CHN cannot invoice |
| Item HSN codes | A product line whose item has no HSN is refused at invoicing |
| Warranty-case SLA targets | Case clocks have no due date (`NO_TARGET`) |
| RMA / supplier-return SLA | `PENDING_CONFIG`: no due dates, no breach is ever reported |
| Supplier MIS metrics | `PENDING_SOURCE` / `SUPPLIER_MASTER_PENDING`: shown empty, not zero |
| Job profitability margin | Labelled **UNVERIFIED** (excludes labour, issued stock and freight) |
| Holidays | Not loaded; the working calendar counts only weekends and lunch |

### 7.3 Stored but not enforced

- Supplier return window (15–20 days).
- Quote follow-up days.
- RMA turnaround target.
- KPI sign-off role.
- Return freight payer: copied onto the RMA, but nothing acts on it.
- BR-11 discount / margin bands: not enforced. The list price is for display only.

### 7.4 Not built / no path in the code

- **Screens** for the repair back end: dispatch batch / DC / POD, repair invoice, payment recording and allocation, full credit
  note, waiver. Also the warranty (BR-09) support case. All exist only as API calls.
- **Job status:**
  - jobs can't be put on hold or cancelled;
  - the job status doesn't move after inspection;
  - a test-review **STOP** has no follow-on path (return unrepaired, beyond economic repair, scrap).
- **Labour-only / no-parts repairs** cannot record a repair or test (§2.1).
- **Supplier PO approval by value (DOFA).** None: any Purchase user can release any PO, although the design notes say release should
  stay blocked.
- **Statuses with no writer.** They exist, but no code ever sets them:
  - PO `CLOSED` / `CANCELLED`;
  - quote `ACCEPTED` / `REJECTED` / `EXPIRED` / `SUPERSEDED`;
  - RFQ `COMPARED` / `CANCELLED`;
  - JIN status beyond `REGISTERED`;
  - material request `RETURNED` / `WITHDRAWN` / `CLOSED`.
- **Quotes don't expire on their own.** Expiry is only checked when an order or authorisation is made.
- **Material change requests** are decisions only: accepting one does not change the request lines.
- **Product sales:**
  - partial-delivery follow-up;
  - price / quantity / substitution change requests (recorded only);
  - milestone invoicing;
  - inter-company transfers;
  - one invoice per outward;
  - product warranty.
- **TDS** short-payments are not modelled: such an invoice never reaches *paid*, so its jobs never auto-close.
- **Credit note on a paid job** does not reopen the job.
- **Email-based password reset**, password expiry / history, and login lock / unlock from the Users screen.
- **Not modelled:** return freight responsibility, root-cause escalation and supplier warranty terms.
- **Audit coverage.** These writes leave no activity-log row:
  - unit photos, inspection media, material-request lines, offer validity marking, GRN photos;
  - item / assembly approval and BOM lines.

  BR-05 steps log to their own table only.
- **Role checks.** Some writes are guarded only at the API layer, with no second check in the database: PO release / acknowledge /
  shipment, cancelling a draft sales order or outward, and releasing a reservation.
- **Customer approval route.** The route leaves out the Engineer role, so if Engineer were ever chosen as customer approver, no one
  could approve.

### 7.5 Code vs. design-notes differences found while writing this

| Design note says | Code does |
|---|---|
| Keep supplier-PO release blocked until DOFA is set (CLAUDE.md §5) | Release is open to Purchase, with no limit |
| "Audit row on every significant write" | A few writes have none (§7.4) |
| Error text never contains internal names (migration 034) | Some BR-12 / BR-13 config messages still name the setting column (e.g. `customer_return_authority_role`). The UI's error cleaner hides most of these. |
| Company-config labels: return window / RMA authority "stored only" | Both are **enforced** by customer returns since migrations 029 / 031 |
| Supplier approval by a configured approver (old comment in the master-data controller) | Removed in 037: suppliers are active at once |
| 7 roles | 8 in the code; External coordinator has no screens or routes of its own |
